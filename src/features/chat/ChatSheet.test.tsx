import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { AiSettingsProvider } from '../../ai/AiSettingsProvider'
import {
  AI_DISCLOSURE_VERSION,
  AI_LIMITS,
  type AiGatewayOkResponse,
  type ChatQueryScope,
  type ChatTurnInput,
} from '../../ai/types'
import { AuthContext, type AuthValue } from '../../auth/authContext'
import { LedgerContext, type LedgerValue } from '../../auth/ledgerContext'
import type { AiUserSettings } from '../../data/aiSettings'

vi.mock('../../lib/supabase', () => ({ supabase: {} }))
vi.mock('../../data/aiSettings', () => ({ getAiUserSettings: vi.fn() }))
vi.mock('../../ai/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ai/client')>()
  return { ...actual, invokeAiFeature: vi.fn() }
})
// Every ledger write path, mocked so the acceptance test can prove none of them
// is reachable from a chat turn (docs/4-1 S12 "ledger write 경로 없음").
vi.mock('../../data/transactions', () => ({
  createTransaction: vi.fn(),
  updateTransaction: vi.fn(),
  deleteTransaction: vi.fn(),
}))
vi.mock('../../data/summary', () => ({
  materializeMonth: vi.fn(),
  materializeMonths: vi.fn(),
  fetchTransactionsInRange: vi.fn(),
}))

import { AiClientError, invokeAiFeature } from '../../ai/client'
import { getAiUserSettings } from '../../data/aiSettings'
import { materializeMonth, materializeMonths } from '../../data/summary'
import { createTransaction, deleteTransaction, updateTransaction } from '../../data/transactions'
import { ChatLauncher } from './ChatLauncher'
import { CHAT_SURFACE_LABEL, CHAT_UNAVAILABLE_MESSAGE, ChatSheet } from './ChatSheet'

const mockedInvoke = vi.mocked(invokeAiFeature)
const mockedSettings = vi.mocked(getAiUserSettings)

const USER_ID = 'user-1'
const LEDGER_ID = 'ledger-1'

const LEDGER_SCOPE: ChatQueryScope = {
  kind: 'ledger',
  asOf: '2026-12-01',
  ranges: [{ start: '2025-01', end: '2025-12' }],
  categories: ['식비'],
  adjusted: false,
  incompleteMonths: [],
}
const LEDGER_CAPTION = '조회 범위 2025-01~2025-12 · 식비 · 2026-12-01 기준'

function aiSettings(enabled: boolean): AiUserSettings {
  return {
    userId: USER_ID,
    inAppAiEnabled: enabled,
    disclosureVersion: enabled ? AI_DISCLOSURE_VERSION : null,
    shareMemoWithAi: true,
    updatedAt: null,
  }
}

/** A gateway `ok: true` envelope. `result` stays `unknown` so a test can send a malformed one. */
function okEnvelope(result: unknown): AiGatewayOkResponse<unknown> {
  return {
    ok: true,
    feature: 'chat_turn',
    result,
    model: 'gpt-5.6-luna',
    usage: { promptTokens: 300, completionTokens: 40 },
    quota: { remainingDaily: 9, remainingMonthly: 59 },
    cached: false,
  }
}

function okResponse(reply: string, scope: ChatQueryScope = LEDGER_SCOPE) {
  return okEnvelope({ reply, scope })
}

function Harness({ hidden = false, onUnavailable = () => {} }) {
  return (
    <>
      <ChatLauncher hidden={hidden} onOpen={() => {}} />
      <ChatSheet open onClose={() => {}} onUnavailable={onUnavailable} />
    </>
  )
}

function renderChat(props: { hidden?: boolean; onUnavailable?: () => void } = {}) {
  const auth: AuthValue = {
    status: 'authed',
    user: { id: USER_ID } as AuthValue['user'],
    session: null,
    signIn: async () => ({}),
    signUp: async () => ({}),
    signOut: async () => {},
  }
  const ledger: LedgerValue = {
    status: 'ready',
    ledgerId: LEDGER_ID,
    ledgerName: '테스트 가계부',
    role: 'viewer',
    canEdit: false,
    canManage: false,
    reload: () => {},
  }
  return render(
    <AuthContext.Provider value={auth}>
      <LedgerContext.Provider value={ledger}>
        <AiSettingsProvider>
          <Harness {...props} />
        </AiSettingsProvider>
      </LedgerContext.Provider>
    </AuthContext.Provider>,
  )
}

const LAUNCHER = { name: `${CHAT_SURFACE_LABEL}에게 묻기` }

beforeEach(() => {
  vi.clearAllMocks()
  mockedSettings.mockResolvedValue(aiSettings(true))
})

describe('ChatSheet + ChatLauncher (S12 / PR-13)', () => {
  it('옵트아웃: 진입 버튼·시트 모두 렌더되지 않고 게이트웨이 호출도 없다', async () => {
    mockedSettings.mockResolvedValue(aiSettings(false))
    renderChat()

    await waitFor(() => expect(mockedSettings).toHaveBeenCalled())
    expect(screen.queryByRole('button', LAUNCHER)).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', LAUNCHER)).not.toBeInTheDocument()
    expect(mockedInvoke).not.toHaveBeenCalled()
  })

  it('한 턴: 사용자 메시지만 chat_turn으로 보내고 답변과 근거 범위 캡션을 렌더한다; 원장 쓰기 경로 호출 없음', async () => {
    mockedInvoke.mockResolvedValue(okResponse('8월 식비는 ₩700,000으로 9월보다 많았습니다.'))
    renderChat()

    // Launcher is available for opted-in members (viewer is enough — read-only).
    expect(await screen.findByRole('button', LAUNCHER)).toBeInTheDocument()
    const box = await screen.findByLabelText('질문')
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '식비 많이 쓴 달?')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))

    expect(
      await screen.findByText('8월 식비는 ₩700,000으로 9월보다 많았습니다.'),
    ).toBeInTheDocument()
    expect(screen.getByText('식비 많이 쓴 달?')).toBeInTheDocument()
    expect(screen.getByText(LEDGER_CAPTION)).toBeInTheDocument()

    expect(mockedInvoke).toHaveBeenCalledTimes(1)
    const body = mockedInvoke.mock.calls[0][0]
    expect(body.feature).toBe('chat_turn')
    expect(body.ledgerId).toBe(LEDGER_ID)
    expect(body.dataVersionHash).toBeUndefined()
    const input = body.input as ChatTurnInput
    expect(Object.keys(input)).toEqual(['messages'])
    expect(input.messages).toEqual([{ role: 'user', content: '식비 많이 쓴 달?' }])

    // Read-only invariant: nothing but the gateway was called.
    expect(createTransaction).not.toHaveBeenCalled()
    expect(updateTransaction).not.toHaveBeenCalled()
    expect(deleteTransaction).not.toHaveBeenCalled()
    expect(materializeMonth).not.toHaveBeenCalled()
    expect(materializeMonths).not.toHaveBeenCalled()
  })

  it('두 번째 턴은 이전 대화를 이어 보내며 history는 12개 이내로 유지된다', async () => {
    mockedInvoke.mockResolvedValue(okResponse('네.'))
    renderChat()
    const box = await screen.findByLabelText('질문')
    await waitFor(() => expect(box).toBeEnabled())

    for (let i = 0; i < 8; i++) {
      await userEvent.type(box, `질문${i}`)
      await userEvent.click(screen.getByRole('button', { name: '보내기' }))
      await waitFor(() => expect(mockedInvoke).toHaveBeenCalledTimes(i + 1))
      await waitFor(() => expect(box).toBeEnabled())
    }

    const last = mockedInvoke.mock.calls.at(-1)![0].input as ChatTurnInput
    expect(last.messages.length).toBeLessThanOrEqual(AI_LIMITS.chatTurn.messagesMax)
    expect(last.messages.at(-1)).toEqual({ role: 'user', content: '질문7' })
    expect(last.messages.at(-2)).toEqual({ role: 'assistant', content: '네.' })
  })

  it('replyMax까지 긴 답변도 전부 보여 주되, 다음 턴에는 contentMax 이내로 잘라 보내 대화가 깨지지 않는다', async () => {
    const longReply = '가'.repeat(AI_LIMITS.chatTurn.replyMax)
    mockedInvoke.mockResolvedValueOnce(okResponse(longReply)).mockResolvedValue(okResponse('네.'))
    renderChat()
    const box = await screen.findByLabelText('질문')
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '질문1')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))
    expect(await screen.findByText(longReply)).toBeInTheDocument()
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '질문2')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledTimes(2))

    const second = mockedInvoke.mock.calls[1][0].input as ChatTurnInput
    for (const m of second.messages) {
      expect(m.content.length).toBeLessThanOrEqual(AI_LIMITS.chatTurn.contentMax)
    }
    expect(second.messages.at(-1)).toEqual({ role: 'user', content: '질문2' })
    // The on-screen history still holds the full reply after the next turn.
    expect(await screen.findByText('네.')).toBeInTheDocument()
    expect(screen.getByText(longReply)).toBeInTheDocument()
  })

  it('두 턴: 요청 input에는 messages만 실리고, 이전 답변은 scope 없이 {role, content}로만 간다', async () => {
    mockedInvoke.mockResolvedValue(okResponse('첫 답변.'))
    renderChat()
    const box = await screen.findByLabelText('질문')
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '첫 질문')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))
    expect(await screen.findByText('첫 답변.')).toBeInTheDocument()
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '둘째 질문')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledTimes(2))

    for (const [body] of mockedInvoke.mock.calls) {
      expect(Object.keys(body.input as ChatTurnInput)).toEqual(['messages'])
    }
    const second = (mockedInvoke.mock.calls[1][0].input as ChatTurnInput).messages
    expect(second).toEqual([
      { role: 'user', content: '첫 질문' },
      { role: 'assistant', content: '첫 답변.' },
      { role: 'user', content: '둘째 질문' },
    ])
    expect(Object.keys(second[1])).toEqual(['role', 'content'])
  })

  it('답변의 근거 범위 캡션은 해당 답변 말풍선 안에 렌더된다', async () => {
    mockedInvoke.mockResolvedValue(okResponse('식비는 줄었습니다.'))
    renderChat()
    const box = await screen.findByLabelText('질문')
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '식비 추이?')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))

    const bubble = (await screen.findByText('식비는 줄었습니다.')).closest('li')
    expect(bubble).not.toBeNull()
    expect(within(bubble!).getByText(LEDGER_CAPTION)).toBeInTheDocument()
  })

  it('장부를 읽지 않은 답변은 none 캡션으로 설명된다', async () => {
    mockedInvoke.mockResolvedValue(
      okResponse('안녕하세요.', { kind: 'none', reason: 'not_needed' }),
    )
    renderChat()
    const box = await screen.findByLabelText('질문')
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '안녕')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))

    const bubble = (await screen.findByText('안녕하세요.')).closest('li')
    expect(within(bubble!).getByText('장부 조회 없음')).toBeInTheDocument()
  })

  it('flag_off: 시트를 잠그고 onUnavailable로 진입 버튼을 숨긴다 (재전송 불가)', async () => {
    mockedInvoke.mockRejectedValue(new AiClientError('flag_off', CHAT_UNAVAILABLE_MESSAGE))
    const onUnavailable = vi.fn()
    renderChat({ onUnavailable })
    const box = await screen.findByLabelText('질문')
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '안녕')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))

    expect(await screen.findByRole('status')).toHaveTextContent(CHAT_UNAVAILABLE_MESSAGE)
    expect(onUnavailable).toHaveBeenCalledTimes(1)
    expect(screen.queryByLabelText('질문')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '보내기' })).not.toBeInTheDocument()
  })

  it('hidden=true면 진입 버튼이 사라진다 (레이아웃이 flag_off 이후 유지하는 세션 상태)', async () => {
    renderChat({ hidden: true })
    await waitFor(() => expect(mockedSettings).toHaveBeenCalled())
    expect(screen.queryByRole('button', LAUNCHER)).not.toBeInTheDocument()
  })

  it('응답의 scope가 잘못되었으면 답변을 렌더하지 않고 형식 오류를 보여 주며, 입력을 되돌려 재시도할 수 있게 한다', async () => {
    mockedInvoke.mockResolvedValueOnce(okEnvelope({ reply: '답변', scope: { kind: 'ledger' } }))
    renderChat()
    const box = await screen.findByLabelText('질문')
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '이번 달 수지?')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))

    expect(await screen.findByText('응답 형식이 올바르지 않습니다.')).toBeInTheDocument()
    expect(box).toHaveValue('이번 달 수지?')
    expect(screen.queryByRole('list', { name: '대화' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '보내기' })).toBeEnabled()
  })

  it('근거 집계 패널은 더 이상 렌더되지 않고, 전송은 스냅샷 로딩과 무관하게 열린다', async () => {
    renderChat()
    const box = await screen.findByLabelText('질문')

    expect(box).toBeEnabled()
    expect(screen.queryByText(/근거 집계/)).not.toBeInTheDocument()
  })

  it('quota_exceeded 등 다른 오류는 메시지를 롤백하고 입력을 되돌려 재시도할 수 있게 한다', async () => {
    mockedInvoke.mockRejectedValueOnce(
      new AiClientError('quota_exceeded', '오늘(한국 시간) AI 이용 한도를 모두 사용했습니다.'),
    )
    renderChat()
    const box = await screen.findByLabelText('질문')
    await waitFor(() => expect(box).toBeEnabled())

    await userEvent.type(box, '이번 달 수지?')
    await userEvent.click(screen.getByRole('button', { name: '보내기' }))

    expect(
      await screen.findByText('오늘(한국 시간) AI 이용 한도를 모두 사용했습니다.'),
    ).toBeInTheDocument()
    expect(box).toHaveValue('이번 달 수지?')
    expect(screen.queryByRole('list', { name: '대화' })).not.toBeInTheDocument()
    // Still usable — the chat flag was not the cause.
    expect(screen.getByRole('button', { name: '보내기' })).toBeEnabled()
  })
})
