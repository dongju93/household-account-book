import { useState } from 'react'

import { describeChatScope, parseChatTurnResult } from '../../ai/chatScope'
import { invokeAiFeature, isAiClientError } from '../../ai/client'
import {
  AI_LIMITS,
  type ChatQueryScope,
  type ChatTurnInput,
  type ChatTurnResult,
} from '../../ai/types'
import { useAiSettings } from '../../ai/useAiSettings'
import { useLedger } from '../../auth/useLedger'
import { describeError } from '../../data/errors'
import { appendUserTurn } from '../../domain/ai/chatTurn'
import { cn } from '../../lib/cn'
import { BottomSheet, Button, inputClassName } from '../../ui'

/**
 * Shown in the sheet header so the surface can never be mistaken for the
 * browser agent (WebMCP) — spec §5.4 / §9 "라벨: 앱 AI vs 브라우저 에이전트".
 */
export const CHAT_SURFACE_LABEL = '앱 AI'
export const CHAT_SURFACE_NOTE =
  '브라우저 에이전트가 아닌 앱 내장 AI입니다. 질문에 필요한 기간의 장부 집계를 조회해 답하며 장부를 수정하지 않습니다.'
export const CHAT_UNAVAILABLE_MESSAGE = '앱 AI 채팅은 아직 열리지 않았습니다.'

/** A message on screen. An answer keeps the scope the Edge reported for it. */
type DisplayMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; scope: ChatQueryScope }

/**
 * Capped in-app ledger Q&A (docs/4 §5.4, PR-13 / tracker S12).
 *
 * Read-only by construction: the only network call this component makes is
 * `invokeAiFeature('chat_turn')`, and the reply is rendered as prose. No
 * data-layer write module is imported here, so a reply can never become a
 * ledger mutation.
 *
 * The client sends the conversation only. The Edge plans which months a question
 * needs, reads those aggregates server-side, and returns the reply with a `scope`
 * describing what it actually read. Each answer shows that scope as a caption, so
 * the provenance of a figure is visible without a client-built snapshot.
 *
 * Gates, in order: opted-out users see nothing (the Edge re-enforces with
 * `forbidden`); a `flag_off` reply — the chat-specific `AI_CHAT_ENABLED` or the
 * global kill switch — locks the sheet and tells the layout to drop the launcher
 * for the rest of the session. History is trimmed by `appendUserTurn` so the Edge
 * caps are met before the round trip rather than discovered as `validation` after it.
 */
export function ChatSheet({
  open,
  onClose,
  onUnavailable,
}: {
  open: boolean
  onClose: () => void
  /** Fired once when the gateway answers `flag_off`; the layout hides the entry. */
  onUnavailable: () => void
}) {
  const { ledgerId } = useLedger()
  const { enabled } = useAiSettings()
  const [history, setHistory] = useState<DisplayMessage[]>([])
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [turnError, setTurnError] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState(false)

  if (!enabled || !ledgerId) return null

  const limits = AI_LIMITS.chatTurn
  const canSend = !sending && !unavailable && draft.trim().length > 0

  async function handleSend() {
    if (!ledgerId || sending || unavailable) return
    const turn = appendUserTurn(history, draft, limits)
    if (!turn.ok) {
      setTurnError(
        turn.reason === 'too_long' ? `메시지는 ${limits.contentMax}자 이내로 입력해 주세요.` : null,
      )
      return
    }

    setSending(true)
    setTurnError(null)
    // Show the question immediately; on failure it is rolled back and the text
    // returned to the box so a retry is one tap, not a retype.
    setHistory(turn.messages)
    setDraft('')
    try {
      const input: ChatTurnInput = { messages: turn.wire }
      const res = await invokeAiFeature<ChatTurnResult>({ feature: 'chat_turn', ledgerId, input })
      const parsed = parseChatTurnResult(res.result)
      if (!parsed) {
        throw new Error('응답 형식이 올바르지 않습니다.')
      }
      setHistory([
        ...turn.messages,
        { role: 'assistant', content: parsed.reply, scope: parsed.scope },
      ])
    } catch (err) {
      setHistory(history)
      setDraft(turn.messages.at(-1)?.content ?? '')
      if (isAiClientError(err) && err.code === 'flag_off') {
        setUnavailable(true)
        onUnavailable()
        return
      }
      setTurnError(isAiClientError(err) ? err.message : describeError(err).message)
    } finally {
      setSending(false)
    }
  }

  return (
    <BottomSheet open={open} onClose={onClose} title={`${CHAT_SURFACE_LABEL}에게 묻기`}>
      <div className="flex flex-col gap-3">
        <p className="text-caption text-ink2 text-pretty">{CHAT_SURFACE_NOTE}</p>

        {history.length > 0 && (
          <ol aria-label="대화" className="flex flex-col gap-2">
            {history.map((m, i) => (
              <li
                key={`${i}-${m.role}`}
                className={cn(
                  'text-body max-w-[88%] rounded-surface px-3 py-2 whitespace-pre-wrap text-pretty',
                  m.role === 'user' ? 'self-end bg-ink text-paper' : 'self-start bg-fill1 text-ink',
                )}
              >
                <span className="sr-only">
                  {m.role === 'user' ? '나: ' : `${CHAT_SURFACE_LABEL}: `}
                </span>
                {m.content}
                {m.role === 'assistant' && (
                  <p className="text-micro mt-1 text-ink2">{describeChatScope(m.scope)}</p>
                )}
              </li>
            ))}
            {sending && (
              <li className="text-caption self-start px-1 text-ink2" aria-live="polite">
                답변 생성 중…
              </li>
            )}
          </ol>
        )}

        {unavailable ? (
          <p role="status" className="text-caption text-ink2">
            {CHAT_UNAVAILABLE_MESSAGE}
          </p>
        ) : (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void handleSend()
            }}
          >
            <label className="sr-only" htmlFor="chat-draft">
              질문
            </label>
            <textarea
              id="chat-draft"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={limits.contentMax}
              rows={2}
              disabled={sending}
              placeholder="예: 식비를 가장 많이 쓴 달은?"
              className={cn(inputClassName, 'min-h-12 resize-none py-2')}
            />
            {turnError && <p className="text-caption text-status-danger">{turnError}</p>}
            <div className="flex items-center justify-between gap-3">
              <span className="text-micro tnum text-ink2">
                {draft.length}/{limits.contentMax}
              </span>
              <Button type="submit" disabled={!canSend} className="w-auto min-w-24">
                보내기
              </Button>
            </div>
          </form>
        )}
      </div>
    </BottomSheet>
  )
}
