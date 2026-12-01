/**
 * Acceptance tests for ai-gateway control flow (docs/4-1 S02).
 * Pure mock deps - no Docker / OpenAI / Deno required.
 *
 * Run: pnpm exec vp test run supabase/functions/ai-gateway/gateway.test.ts
 */

import { describe, expect, it } from 'vite-plus/test'

import {
  CACHEABLE_FEATURES,
  FEATURE_MIN_ROLE,
  RAW_BODY_MAX_BYTES,
  OPENAI_REASONING_EFFORTS,
  REASONING_ESTIMATE_TOKENS,
  REASONING_HEADROOM_TOKENS,
  TOKEN_ESTIMATE,
  VISIBLE_OUTPUT_TOKENS,
  CHAT_TURN_DEADLINE_CEILING_MS,
  chatTurnDeadlineMsFor,
} from './config.ts'
import { CHAT_TURN_LIMITS } from './config.ts'
import { handleAiGateway, safetyIdentifierFor, type GatewayDeps } from './gateway.ts'
import { OpenAIError } from './openai.ts'
import {
  parseGatewayBody,
  validateFeatureInput,
  validateFeatureResult,
  validateGatewayEnvelope,
} from './validate.ts'

const LEDGER = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const VALID_INSIGHT_BULLETS = [
  '쇼핑 지출은 입력된 목표와 실적을 비교해 다음 달 목표 이내로 맞추는 행동을 제안합니다.',
  '저축은 수지와 목표까지 남은 금액 안에서 실제로 배정 가능한 범위만 안내합니다.',
  '상위 지출 비중은 삭감 근거가 아니라 다음 달 중간 점검의 우선순위로만 활용합니다.',
]

function baseNlBody(over: Record<string, unknown> = {}) {
  return {
    feature: 'nl_txn_parse',
    ledgerId: LEDGER,
    input: {
      text: '어제 스타벅스 4500원 식비',
      today: '2026-07-11',
      categories: [{ id: 'c1', name: '식비', type: 'expense' }],
    },
    ...over,
  }
}

function insightBody(over: Record<string, unknown> = {}) {
  return {
    feature: 'month_insight',
    ledgerId: LEDGER,
    dataVersionHash: 'abc123hash',
    input: {
      month: '2026-07',
      summary: {
        incomeTotal: 100,
        expenseTotal: 50,
        savingTotal: 10,
        investmentTotal: 0,
        balance: 40,
      },
      achievements: [],
      topExpenses: [{ name: '식비', amount: 50, pct: 100 }],
    },
    ...over,
  }
}

type TrackedDeps = GatewayDeps & {
  claims: number
  refunds: number
  settles: number
  openAiCalls: number
}

function makeDeps(partial: Partial<GatewayDeps> = {}): TrackedDeps {
  const counters = { claims: 0, refunds: 0, settles: 0, openAiCalls: 0 }

  const deps: TrackedDeps = {
    claims: 0,
    refunds: 0,
    settles: 0,
    openAiCalls: 0,
    model: 'gpt-5.6-luna',
    reasoningEffort: 'low',
    aiFeaturesEnabledEnv: 'true',
    aiChatEnabledEnv: 'true',
    getUserId: async (h) => (h?.toLowerCase().startsWith('bearer ') ? USER : null),
    isInAppAiEnabled: async () => true,
    isLedgerMember: async () => true,
    lookupCache: async () => null,
    claimQuota: async () => ({
      ok: true as const,
      remaining_daily: 39,
      remaining_monthly: 399,
      remaining_tokens_month: 199500,
      // Claim-day pin: settle/refund must receive this exact KST day.
      day: '2026-07-11',
    }),
    settleQuota: async () => {},
    refundQuota: async () => {},
    upsertCache: async () => {},
    callOpenAI: async () => ({
      content: { ok: true },
      model: 'gpt-5.6-luna',
      promptTokens: 10,
      completionTokens: 5,
    }),
    callOpenAIPrompt: async () => {
      throw new Error('callOpenAIPrompt not scripted for this test')
    },
    listChatCategories: async () => [],
    readChatLedgerMonths: async () => ({ rows: [], incompleteMonths: [] }),
    logAudit: () => {},
    nowMs: () => 1_000_000,
    ...partial,
  }

  const claimInner = deps.claimQuota
  deps.claimQuota = async (...args) => {
    counters.claims++
    deps.claims = counters.claims
    return claimInner(...args)
  }
  const refundInner = deps.refundQuota
  deps.refundQuota = async (...args) => {
    counters.refunds++
    deps.refunds = counters.refunds
    return refundInner(...args)
  }
  const settleInner = deps.settleQuota
  deps.settleQuota = async (...args) => {
    counters.settles++
    deps.settles = counters.settles
    return settleInner(...args)
  }
  const openAiInner = deps.callOpenAI
  deps.callOpenAI = async (...args) => {
    counters.openAiCalls++
    deps.openAiCalls = counters.openAiCalls
    return openAiInner(...args)
  }
  // chat_turn's plan and answer calls count as provider calls too.
  const promptInner = deps.callOpenAIPrompt
  deps.callOpenAIPrompt = async (...args) => {
    counters.openAiCalls++
    deps.openAiCalls = counters.openAiCalls
    return promptInner(...args)
  }

  return deps
}

async function postJson(
  body: unknown,
  deps: GatewayDeps,
  opts: { auth?: boolean } = { auth: true },
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.auth !== false) headers.Authorization = 'Bearer test-jwt'
  const req = new Request('http://localhost/functions/v1/ai-gateway', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  return handleAiGateway(req, deps)
}

describe('S02 ai-gateway acceptance', () => {
  it('무JWT → unauthorized (claim 전)', async () => {
    const deps = makeDeps()
    const res = await postJson(baseNlBody(), deps, { auth: false })
    expect(res.status).toBe(401)
    const json = await res.json()
    expect(json.ok).toBe(false)
    expect(json.code).toBe('unauthorized')
    expect(deps.claims).toBe(0)
    expect(deps.openAiCalls).toBe(0)
  })

  it('옵트아웃 → forbidden (claim 전)', async () => {
    const deps = makeDeps({ isInAppAiEnabled: async () => false })
    const res = await postJson(baseNlBody(), deps)
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('forbidden')
    expect(deps.claims).toBe(0)
    expect(deps.openAiCalls).toBe(0)
  })

  it('역할 부족 / 타 ledger → forbidden (claim 전)', async () => {
    const deps = makeDeps({ isLedgerMember: async () => false })
    const res = await postJson(baseNlBody(), deps)
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('forbidden')
    expect(deps.claims).toBe(0)
    expect(deps.openAiCalls).toBe(0)
  })

  it('payload 초과 -> validation (OpenAI/claim 없음)', async () => {
    const deps = makeDeps()
    const huge = 'x'.repeat(RAW_BODY_MAX_BYTES + 1)
    const req = new Request('http://localhost/functions/v1/ai-gateway', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-jwt',
        'Content-Type': 'application/json',
      },
      body: huge,
    })
    const res = await handleAiGateway(req, deps)
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('validation')
    expect(deps.claims).toBe(0)
    expect(deps.openAiCalls).toBe(0)
  })

  it('feature field limit (text>200) → validation, no claim', async () => {
    const deps = makeDeps()
    const res = await postJson(
      baseNlBody({
        input: {
          text: '가'.repeat(201),
          today: '2026-07-11',
          categories: [{ id: 'c1', name: '식비', type: 'expense' }],
        },
      }),
      deps,
    )
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('validation')
    expect(deps.claims).toBe(0)
  })

  it('쿼터 초과 → 429 + 한국어 메시지', async () => {
    const deps = makeDeps({
      claimQuota: async () => ({ ok: false, reason: 'daily' }),
    })
    const res = await postJson(baseNlBody(), deps)
    expect(res.status).toBe(429)
    const json = await res.json()
    expect(json.code).toBe('quota_exceeded')
    expect(json.message).toContain('오늘')
    expect(json.message).toContain('한도')
    expect(deps.openAiCalls).toBe(0)
  })

  it('월 쿼터 초과 메시지는 이번 달 문구', async () => {
    const deps = makeDeps({
      claimQuota: async () => ({ ok: false, reason: 'monthly' }),
    })
    const res = await postJson(baseNlBody(), deps)
    expect((await res.json()).message).toContain('이번 달')
  })

  it('캐시 히트 시 quota 미차감 (cacheable feature)', async () => {
    const deps = makeDeps({
      lookupCache: async () => ({
        // Schema requires 2–4 bullets; this cached result is valid.
        result: {
          bullets: VALID_INSIGHT_BULLETS,
          groundedMonth: '2026-07',
        },
        model: 'gpt-5.6-luna',
        reasoningEffort: 'low',
      }),
    })
    const res = await postJson(insightBody(), deps)
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.ok).toBe(true)
    expect(json.cached).toBe(true)
    expect(deps.claims).toBe(0)
    expect(deps.openAiCalls).toBe(0)
  })

  it('현재 모델과 다른 캐시 행은 miss로 처리한다', async () => {
    const deps = makeDeps({
      lookupCache: async () => ({
        result: {
          bullets: VALID_INSIGHT_BULLETS,
          groundedMonth: '2026-07',
        },
        model: 'legacy-provider-model',
        reasoningEffort: 'low',
      }),
      callOpenAI: async () => ({
        content: {
          bullets: VALID_INSIGHT_BULLETS,
          groundedMonth: '2026-07',
        },
        model: 'gpt-5.6-luna',
        promptTokens: 10,
        completionTokens: 5,
      }),
    })

    const res = await postJson(insightBody(), deps)
    expect(res.status).toBe(200)
    expect((await res.json()).cached).toBe(false)
    expect(deps.claims).toBe(1)
    expect(deps.openAiCalls).toBe(1)
  })

  it('현재 reasoning effort와 다른 캐시 행은 miss로 처리한다', async () => {
    const deps = makeDeps({
      reasoningEffort: 'high',
      lookupCache: async () => ({
        result: {
          bullets: VALID_INSIGHT_BULLETS,
          groundedMonth: '2026-07',
        },
        model: 'gpt-5.6-luna',
        reasoningEffort: 'low',
      }),
      callOpenAI: async (args) => ({
        content: {
          bullets: VALID_INSIGHT_BULLETS,
          groundedMonth: '2026-07',
        },
        model: args.model,
        promptTokens: 10,
        completionTokens: 5,
      }),
    })

    const res = await postJson(insightBody(), deps)
    expect(res.status).toBe(200)
    expect((await res.json()).cached).toBe(false)
    expect(deps.claims).toBe(1)
    expect(deps.openAiCalls).toBe(1)
  })

  it('새 캐시 행에 현재 reasoning effort를 저장한다', async () => {
    let stored: Parameters<GatewayDeps['upsertCache']>[0] | undefined
    const deps = makeDeps({
      reasoningEffort: 'high',
      upsertCache: async (args) => {
        stored = args
      },
      callOpenAI: async (args) => ({
        content: {
          bullets: VALID_INSIGHT_BULLETS,
          groundedMonth: '2026-07',
        },
        model: args.model,
        promptTokens: 10,
        completionTokens: 5,
      }),
    })

    const res = await postJson(insightBody(), deps)
    expect(res.status).toBe(200)
    expect(stored).toMatchObject({
      model: 'gpt-5.6-luna',
      reasoningEffort: 'high',
    })
  })

  it('malformed cache row is treated as miss (regenerate, not serve poison)', async () => {
    const deps = makeDeps({
      lookupCache: async () => ({
        // Valid JSON historically cached, but bullets is not a string[].
        result: { bullets: 'not-an-array', groundedMonth: '2026-07' },
        model: 'gpt-5.6-luna',
        reasoningEffort: 'low',
      }),
      callOpenAI: async () => ({
        content: {
          bullets: VALID_INSIGHT_BULLETS,
          groundedMonth: '2026-07',
        },
        model: 'gpt-5.6-luna',
        promptTokens: 10,
        completionTokens: 5,
      }),
    })
    const res = await postJson(insightBody(), deps)
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.ok).toBe(true)
    expect(json.cached).toBe(false)
    expect(json.result.bullets).toEqual(VALID_INSIGHT_BULLETS)
    expect(deps.claims).toBe(1)
    expect(deps.openAiCalls).toBe(1)
    expect(deps.settles).toBe(1)
  })

  it('upstream 실패 시 refund', async () => {
    let refundDay: string | undefined
    let audit:
      | { code?: string; error_detail?: string; upstream_status?: number; upstream_reason?: string }
      | undefined
    const deps = makeDeps({
      callOpenAI: async () => {
        throw new OpenAIError('upstream', 'OpenAI HTTP 401: Incorrect API key', {
          status: 401,
          reason: 'http',
        })
      },
      refundQuota: async (_userId, _feature, _estimate, claimDay) => {
        refundDay = claimDay
      },
      logAudit: (entry) => {
        audit = entry
      },
    })
    const res = await postJson(baseNlBody(), deps)
    expect(res.status).toBe(502)
    const json = await res.json()
    expect(json.code).toBe('upstream')
    // Client body stays generic — no provider status/body leak.
    expect(json.message).not.toContain('401')
    expect(json.message).not.toContain('API key')
    expect(deps.claims).toBe(1)
    expect(deps.refunds).toBe(1)
    expect(deps.settles).toBe(0)
    // Refund must use claim day, not a recomputed completion-day kst_today.
    expect(refundDay).toBe('2026-07-11')
    // Ops audit must carry the real cause so Dashboard logs are actionable.
    expect(audit?.code).toBe('upstream')
    expect(audit?.upstream_status).toBe(401)
    expect(audit?.upstream_reason).toBe('http')
    expect(audit?.error_detail).toContain('401')
  })

  it('provider usage가 있는 실패는 refund하지 않고 실제 사용량으로 settle한다', async () => {
    let settled: { promptTokens: number; completionTokens: number; claimDay: string } | undefined
    let auditTokens: number | undefined
    const deps = makeDeps({
      callOpenAI: async () => {
        throw new OpenAIError('upstream', 'OpenAI response incomplete: max_output_tokens', {
          reason: 'incomplete',
          usage: { promptTokens: 120, completionTokens: 16_400 },
        })
      },
      settleQuota: async (_userId, _feature, promptTokens, completionTokens, _estimate, day) => {
        settled = { promptTokens, completionTokens, claimDay: day }
      },
      logAudit: (entry) => {
        auditTokens = entry.tokens
      },
    })

    const res = await postJson(baseNlBody(), deps)

    expect(res.status).toBe(502)
    expect(deps.claims).toBe(1)
    expect(deps.settles).toBe(1)
    expect(deps.refunds).toBe(0)
    expect(settled).toEqual({
      promptTokens: 120,
      completionTokens: 16_400,
      claimDay: '2026-07-11',
    })
    expect(auditTokens).toBe(16_520)
  })

  it('성공 경로: claim -> OpenAI -> settle', async () => {
    let settleDay: string | undefined
    const deps = makeDeps({
      settleQuota: async (_u, _f, _p, _c, _e, claimDay) => {
        settleDay = claimDay
      },
    })
    const res = await postJson(baseNlBody(), deps)
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.ok).toBe(true)
    expect(json.feature).toBe('nl_txn_parse')
    expect(deps.claims).toBe(1)
    expect(deps.openAiCalls).toBe(1)
    expect(deps.settles).toBe(1)
    expect(deps.refunds).toBe(0)
    // Settle must use claim day so a midnight-crossing OpenAI call releases the
    // same day's tokens_reserved (P2 claim-day settlement).
    expect(settleDay).toBe('2026-07-11')
  })

  it('파싱된 모델·reasoning을 OpenAI 경계에 전달한다', async () => {
    let providerArgs: Parameters<GatewayDeps['callOpenAI']>[0] | undefined
    const deps = makeDeps({
      model: 'gpt-5.6-terra',
      reasoningEffort: 'xhigh',
      callOpenAI: async (args) => {
        providerArgs = args
        return {
          content: { ok: true },
          model: args.model,
          promptTokens: 10,
          completionTokens: 5,
        }
      },
    })

    const res = await postJson(baseNlBody(), deps)
    expect(res.status).toBe(200)
    expect(providerArgs).toMatchObject({
      model: 'gpt-5.6-terra',
      reasoningEffort: 'xhigh',
    })
  })

  it('원시 user id 대신 해시된 safety identifier를 보낸다', async () => {
    let providerArgs: Parameters<GatewayDeps['callOpenAI']>[0] | undefined
    const deps = makeDeps({
      callOpenAI: async (args) => {
        providerArgs = args
        return { content: { ok: true }, model: args.model, promptTokens: 10, completionTokens: 5 }
      },
    })

    await postJson(baseNlBody(), deps)
    // The provider must never receive auth.users.id: it keys our audit log and
    // every RLS policy, so leaking it exports an internal join key.
    expect(providerArgs?.safetyIdentifier).not.toBe(USER)
    expect(providerArgs?.safetyIdentifier).toMatch(/^[0-9a-f]{64}$/)
    // Stable per user, or OpenAI-side abuse tracking is worthless.
    expect(providerArgs?.safetyIdentifier).toBe(await safetyIdentifierFor(USER))
    expect(await safetyIdentifierFor(USER)).not.toBe(await safetyIdentifierFor(LEDGER))
  })

  it('max_output_tokens는 reasoning 헤드룸을 포함한다', async () => {
    // The whole point of the migration fix: a visible-only budget gets consumed
    // during reasoning and returns `incomplete` with nothing usable, already billed.
    let providerArgs: Parameters<GatewayDeps['callOpenAI']>[0] | undefined
    let claimedEstimate = -1
    const deps = makeDeps({
      reasoningEffort: 'high',
      claimQuota: async (_u, _f, tokenEstimate) => {
        claimedEstimate = tokenEstimate
        return {
          ok: true,
          remaining_daily: 9,
          remaining_monthly: 99,
          remaining_tokens_month: 1000,
          day: '2026-07-11',
        }
      },
      callOpenAI: async (args) => {
        providerArgs = args
        return { content: { ok: true }, model: args.model, promptTokens: 10, completionTokens: 5 }
      },
    })

    await postJson(baseNlBody(), deps)
    expect(providerArgs?.maxOutputTokens).toBe(
      VISIBLE_OUTPUT_TOKENS.nl_txn_parse + REASONING_HEADROOM_TOKENS.high,
    )
    expect(providerArgs?.maxOutputTokens).toBeGreaterThan(VISIBLE_OUTPUT_TOKENS.nl_txn_parse)
    // Reasoning tokens are billed as output, so the reservation must cover them too.
    expect(claimedEstimate).toBe(TOKEN_ESTIMATE.nl_txn_parse + REASONING_ESTIMATE_TOKENS.high)
  })

  it("effort 'none'이면 헤드룸 없이 가시 출력 예산만 쓴다", async () => {
    let providerArgs: Parameters<GatewayDeps['callOpenAI']>[0] | undefined
    const deps = makeDeps({
      reasoningEffort: 'none',
      callOpenAI: async (args) => {
        providerArgs = args
        return { content: { ok: true }, model: args.model, promptTokens: 10, completionTokens: 5 }
      },
    })

    await postJson(baseNlBody(), deps)
    expect(providerArgs?.maxOutputTokens).toBe(VISIBLE_OUTPUT_TOKENS.nl_txn_parse)
  })

  it('settle/refund use claim day even when claim day ≠ wall-clock today', async () => {
    // Simulates claim just before KST midnight and settle/refund after: the
    // gateway must forward the claim-returned day, not invent a new one.
    const claimDay = '2026-07-31'
    let settleDay: string | undefined
    let refundDay: string | undefined

    const settleDeps = makeDeps({
      claimQuota: async () => ({
        ok: true as const,
        remaining_daily: 1,
        remaining_monthly: 10,
        remaining_tokens_month: 1000,
        day: claimDay,
      }),
      settleQuota: async (_u, _f, _p, _c, _e, day) => {
        settleDay = day
      },
    })
    const okRes = await postJson(baseNlBody(), settleDeps)
    expect(okRes.status).toBe(200)
    expect(settleDay).toBe(claimDay)

    const refundDeps = makeDeps({
      claimQuota: async () => ({
        ok: true as const,
        remaining_daily: 1,
        remaining_monthly: 10,
        remaining_tokens_month: 1000,
        day: claimDay,
      }),
      callOpenAI: async () => {
        throw new OpenAIError('upstream', 'timeout')
      },
      refundQuota: async (_u, _f, _e, day) => {
        refundDay = day
      },
    })
    const failRes = await postJson(baseNlBody(), refundDeps)
    expect(failRes.status).toBe(502)
    expect(refundDay).toBe(claimDay)
  })

  it('flag_off when AI_FEATURES_ENABLED is not true', async () => {
    const deps = makeDeps({ aiFeaturesEnabledEnv: 'false' })
    const res = await postJson(baseNlBody(), deps)
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('flag_off')
    expect(deps.claims).toBe(0)
  })
})

describe('validate envelope', () => {
  it('rejects invalid ledgerId', () => {
    const r = validateGatewayEnvelope(baseNlBody({ ledgerId: 'not-uuid' }))
    expect(r.ok).toBe(false)
  })

  it('accepts valid nl body', () => {
    const r = validateGatewayEnvelope(baseNlBody())
    expect(r.ok).toBe(true)
  })

  it('parseGatewayBody rejects oversize before deep parse', () => {
    const raw = 'x'.repeat(100)
    const r = parseGatewayBody(raw, RAW_BODY_MAX_BYTES + 10, RAW_BODY_MAX_BYTES)
    expect(r.ok).toBe(false)
  })
})

describe('validateFeatureInput period_explain', () => {
  const baseInput = {
    periodKey: '3m:2026-03_2026-05',
    months: [{ month: '2026-03', income: 1, expense: 1, saving: 0, investment: 0, balance: 0 }],
  }

  it('rejects empty months', () => {
    const r = validateFeatureInput('period_explain', { ...baseInput, months: [] })
    expect(r.ok).toBe(false)
  })

  it('accepts input without topCategories', () => {
    const r = validateFeatureInput('period_explain', baseInput)
    expect(r.ok).toBe(true)
  })

  it('rejects a month whose balance contradicts its fund totals', () => {
    const r = validateFeatureInput('period_explain', {
      ...baseInput,
      months: [{ ...baseInput.months[0], balance: 999 }],
    })
    expect(r.ok).toBe(false)
  })

  it('accepts progress for the latest partial month and rejects a mismatched month', () => {
    const progress = { asOf: '2026-03-20', dayOfMonth: 20, daysInMonth: 31 }
    const ok = validateFeatureInput('period_explain', { ...baseInput, progress })
    const mismatch = validateFeatureInput('period_explain', {
      ...baseInput,
      progress: { ...progress, asOf: '2026-04-20' },
    })

    expect(ok.ok).toBe(true)
    expect(mismatch.ok).toBe(false)
  })

  it('rejects more than 5 topCategories', () => {
    const topCategories = Array.from({ length: 6 }, (_, i) => ({
      name: `cat-${i}`,
      amount: 1000,
      pct: 10,
    }))
    const r = validateFeatureInput('period_explain', { ...baseInput, topCategories })
    expect(r.ok).toBe(false)
  })

  it('rejects malformed topCategories items', () => {
    const r = validateFeatureInput('period_explain', {
      ...baseInput,
      topCategories: [{ name: '', amount: 1000, pct: 10 }],
    })
    expect(r.ok).toBe(false)
  })

  it('accepts a 40-char name but rejects a longer one (categories.name is 1..40)', () => {
    const ok = validateFeatureInput('period_explain', {
      ...baseInput,
      topCategories: [{ name: 'ㄱ'.repeat(40), amount: 1000, pct: 10 }],
    })
    expect(ok.ok).toBe(true)

    const tooLong = validateFeatureInput('period_explain', {
      ...baseInput,
      topCategories: [{ name: 'ㄱ'.repeat(41), amount: 1000, pct: 10 }],
    })
    expect(tooLong.ok).toBe(false)
  })

  it('counts astral characters like PostgreSQL length(), not UTF-16 units', () => {
    // 21 emoji = 21 code points (DB-legal under length(name) <= 40) but JS length 42.
    const emojiName = '🎉'.repeat(21)
    expect(emojiName.length).toBe(42)

    const ok = validateFeatureInput('period_explain', {
      ...baseInput,
      topCategories: [{ name: emojiName, amount: 1000, pct: 10 }],
    })
    expect(ok.ok).toBe(true)

    // 41 code points is over the DB limit regardless of encoding.
    const tooLong = validateFeatureInput('period_explain', {
      ...baseInput,
      topCategories: [{ name: '🎉'.repeat(41), amount: 1000, pct: 10 }],
    })
    expect(tooLong.ok).toBe(false)
  })

  it('accepts domain-computed recent category changes', () => {
    const r = validateFeatureInput('period_explain', {
      ...baseInput,
      categoryChanges: [
        {
          name: '식비',
          previousAmount: 300000,
          latestAmount: 180000,
          delta: -120000,
          deltaPct: -40,
        },
      ],
    })
    expect(r.ok).toBe(true)
  })

  it('rejects malformed recent category changes', () => {
    const r = validateFeatureInput('period_explain', {
      ...baseInput,
      categoryChanges: [
        {
          name: '식비',
          previousAmount: 300000,
          latestAmount: 180000,
          delta: '감소',
          deltaPct: -40,
        },
      ],
    })
    expect(r.ok).toBe(false)
  })

  it('rejects a category delta that contradicts its monthly amounts', () => {
    const r = validateFeatureInput('period_explain', {
      ...baseInput,
      categoryChanges: [
        {
          name: '식비',
          previousAmount: 300000,
          latestAmount: 180000,
          delta: -100000,
          deltaPct: -40,
        },
      ],
    })
    expect(r.ok).toBe(false)
  })
})

describe('DB-mirroring length limits count code points', () => {
  it('nl_txn_parse accepts a 40-code-point emoji category name', () => {
    const emojiName = '🎉'.repeat(40)
    expect(emojiName.length).toBe(80)

    const ok = validateFeatureInput('nl_txn_parse', {
      text: '어제 스타벅스 4500원',
      today: '2026-07-11',
      categories: [{ id: 'c1', name: emojiName, type: 'expense' }],
    })
    expect(ok.ok).toBe(true)

    const tooLong = validateFeatureInput('nl_txn_parse', {
      text: '어제 스타벅스 4500원',
      today: '2026-07-11',
      categories: [{ id: 'c1', name: '🎉'.repeat(41), type: 'expense' }],
    })
    expect(tooLong.ok).toBe(false)
  })

  it('category_suggest accepts a 200-code-point emoji memo', () => {
    const emojiMemo = '🎉'.repeat(200)
    expect(emojiMemo.length).toBe(400)

    const ok = validateFeatureInput('category_suggest', {
      memo: emojiMemo,
      categories: [{ id: 'c1', name: '식비', type: 'expense' }],
    })
    expect(ok.ok).toBe(true)

    const tooLong = validateFeatureInput('category_suggest', {
      memo: '🎉'.repeat(201),
      categories: [{ id: 'c1', name: '식비', type: 'expense' }],
    })
    expect(tooLong.ok).toBe(false)
  })
})

describe('feature matrix sanity', () => {
  it('nl_txn_parse is editor; month_insight is viewer', () => {
    expect(FEATURE_MIN_ROLE.nl_txn_parse).toBe('editor')
    expect(FEATURE_MIN_ROLE.month_insight).toBe('viewer')
  })

  it('cacheable set matches design', () => {
    expect(CACHEABLE_FEATURES.has('month_insight')).toBe(true)
    expect(CACHEABLE_FEATURES.has('nl_txn_parse')).toBe(false)
  })

  it('token estimates align with §4.8.1', () => {
    expect(TOKEN_ESTIMATE.nl_txn_parse).toBe(500)
    expect(TOKEN_ESTIMATE.month_insight).toBe(750)
  })

  it('every reasoning effort has a headroom and an estimate', () => {
    // A missing entry would silently make max_output_tokens NaN and send an
    // invalid request, so the records must stay total over the effort union.
    for (const effort of OPENAI_REASONING_EFFORTS) {
      expect(Number.isInteger(REASONING_HEADROOM_TOKENS[effort])).toBe(true)
      expect(Number.isInteger(REASONING_ESTIMATE_TOKENS[effort])).toBe(true)
      // Headroom is a ceiling, the estimate is the expected case: never inverted.
      expect(REASONING_HEADROOM_TOKENS[effort]).toBeGreaterThanOrEqual(
        REASONING_ESTIMATE_TOKENS[effort],
      )
    }
    expect(REASONING_HEADROOM_TOKENS.none).toBe(0)
    expect(REASONING_ESTIMATE_TOKENS.none).toBe(0)
  })
})

describe('validateFeatureResult (structured output schema)', () => {
  it('accepts a period interpretation with actionable advice', () => {
    const r = validateFeatureResult('period_explain', {
      bullets: [
        '최근 달에는 지출 감소와 수지 개선이 함께 나타났지만, 식비 감소가 일회성인지 반복 가능한 변화인지는 거래 내역 확인이 필요합니다.',
        '식비의 최근 거래를 반복 지출과 일회성 지출로 구분해 감소 원인을 확인하고, 다음 달에도 적용할 지출 규칙 하나를 정하면 완료입니다.',
      ],
      periodKey: '3m:2026-03_2026-05',
    })
    expect(r.ok).toBe(true)
  })

  it('rejects a period result that omits interpretation or falls back to short filler', () => {
    const noInterpretation = validateFeatureResult('period_explain', {
      bullets: [
        '식비 거래를 확인하고 다음 달 규칙을 정하세요.',
        '식비 거래를 확인하고 다음 달 규칙을 정하세요.',
      ],
      periodKey: '3m:2026-03_2026-05',
    })
    const shortAdvice = validateFeatureResult('period_explain', {
      bullets: [
        '최근 달에는 지출 감소와 수지 개선이 함께 나타났지만, 같은 변화가 반복될지는 거래 내역 확인이 필요합니다.',
        '절약하세요.',
      ],
      periodKey: '3m:2026-03_2026-05',
    })

    expect(noInterpretation.ok).toBe(false)
    expect(shortAdvice.ok).toBe(false)
  })

  it('accepts a well-formed month_insight result', () => {
    const r = validateFeatureResult('month_insight', {
      bullets: VALID_INSIGHT_BULLETS,
      groundedMonth: '2026-07',
    })
    expect(r.ok).toBe(true)
  })

  it('rejects non-array bullets (would crash AiInsightCard map)', () => {
    const r = validateFeatureResult('month_insight', {
      bullets: 'oops',
      groundedMonth: '2026-07',
    })
    expect(r.ok).toBe(false)
  })

  it('accepts two useful bullets without forcing filler', () => {
    const r = validateFeatureResult('month_insight', {
      bullets: VALID_INSIGHT_BULLETS.slice(0, 2),
      groundedMonth: '2026-07',
    })
    expect(r.ok).toBe(true)
  })

  it('rejects too few bullets', () => {
    const r = validateFeatureResult('month_insight', {
      bullets: VALID_INSIGHT_BULLETS.slice(0, 1),
      groundedMonth: '2026-07',
    })
    expect(r.ok).toBe(false)
  })

  it('rejects advice that reduces a budget limit by the overspend amount', () => {
    const r = validateFeatureResult('month_insight', {
      bullets: [
        '쇼핑 한도를 초과분 규모로 축소하고 식비·모임은 현재 수준 그대로 유지하세요.',
        '쇼핑 지출은 다음 달 기존 목표 이내로 맞추고 월 중간에 실적을 다시 확인하세요.',
      ],
      groundedMonth: '2026-07',
    })
    expect(r.ok).toBe(false)
  })

  it('rejects bullets that repeat target, actual, and overspend amounts', () => {
    const r = validateFeatureResult('month_insight', {
      bullets: [
        '쇼핑 지출이 ₩503,855로 목표 ₩200,000을 ₩303,855 초과했으니 다음 달에는 ₩200,000 이내로 맞추세요.',
        '쇼핑은 예산상 계획 비중보다 실제 지출 비중이 높으므로 이번 달 소비 내역을 확인하세요.',
      ],
      groundedMonth: '2026-07',
    })
    expect(r.ok).toBe(false)
  })

  it('accepts reducing actual spending while keeping the existing limit', () => {
    const r = validateFeatureResult('month_insight', {
      bullets: [
        '쇼핑 한도 ₩200,000은 유지하고 다음 달 실제 지출을 이번 달보다 ₩303,855 줄이세요.',
        '쇼핑 지출은 다음 달 기존 목표 이내로 맞추고 월 중간에 실적을 다시 확인하세요.',
      ],
      groundedMonth: '2026-07',
    })
    expect(r.ok).toBe(true)
  })

  it('accepts an actionable month-close decision plan', () => {
    const r = validateFeatureResult('month_close_narrative', {
      summary:
        '이번 마감은 중복 거래 여부를 먼저 확정한 뒤 식비 초과의 성격을 구분하는 순서가 핵심입니다.',
      actions: [
        '6월 14일 식비 거래가 실제 이중 입력인지 결제 내역과 대조하고, 중복이면 한 건을 삭제하며 정상 거래면 유지 사유를 메모하면 확인 완료입니다.',
        '식비 내역을 반복 지출과 일회성 지출로 나누어 보고, 다음 달 시작 전 반복 지출 규칙을 정하거나 일회성 비용을 반영해 예산 조정 여부를 확정하세요.',
      ],
      groundedMonth: '2026-06',
    })
    expect(r.ok).toBe(true)
  })

  it('rejects a month-close result that falls back to a short information list', () => {
    const r = validateFeatureResult('month_close_narrative', {
      summary: '식비 초과, 저축 미달',
      actions: ['식비를 주의하세요.'],
      groundedMonth: '2026-06',
    })
    expect(r.ok).toBe(false)
  })

  it('accepts nl_txn_parse with null draft fields', () => {
    const r = validateFeatureResult('nl_txn_parse', {
      draft: {
        amount: null,
        type: null,
        categoryName: null,
        date: null,
        memo: null,
      },
      confidence: 'low',
      warnings: ['금액 불명'],
    })
    expect(r.ok).toBe(true)
  })

  it('rejects nl_txn_parse missing draft', () => {
    const r = validateFeatureResult('nl_txn_parse', {
      confidence: 'high',
      warnings: [],
    })
    expect(r.ok).toBe(false)
  })
})

// ── chat_turn: plan → server-side ledger read → answer ───────────────────────

/** 2026-12-01 12:00 KST — "작년" = 2025, "재작년" = 2024. */
const CHAT_NOW_MS = Date.parse('2026-12-01T03:00:00Z')

function chatBody(messages: unknown = [{ role: 'user', content: '작년 월별 식비는?' }]) {
  return { feature: 'chat_turn', ledgerId: LEDGER, input: { messages } }
}

type PromptCall = Parameters<GatewayDeps['callOpenAIPrompt']>[0]

/** Rows the fake `chat_ledger_months` returns: 식비 = month number × ₩10,000. */
function fakeLedgerRows(months: string[]) {
  return months.flatMap((m) => [
    {
      month: m,
      category: '식비',
      type: 'expense',
      amount: Number(m.slice(5)) * 10_000,
      target: 500_000,
    },
    { month: m, category: '급여', type: 'income', amount: 3_000_000, target: null },
  ])
}

/**
 * Scripted provider: each turn makes a plan call (answered with `plans[i]`)
 * and an answer call. Records every prompt and every ledger read.
 */
function chatHarness(
  plans: unknown[],
  over: Partial<GatewayDeps> = {},
  answer: unknown = { reply: '답변입니다.' },
) {
  const calls: PromptCall[] = []
  const reads: { months: string[]; today: string }[] = []
  let planIndex = 0
  const deps = makeDeps({
    nowMs: () => CHAT_NOW_MS,
    listChatCategories: async () => [
      { name: '식비', type: 'expense' },
      { name: '급여', type: 'income' },
    ],
    readChatLedgerMonths: async (_ledger, months, today) => {
      reads.push({ months, today })
      return { rows: fakeLedgerRows(months), incompleteMonths: [] }
    },
    callOpenAIPrompt: async (args) => {
      calls.push(args)
      const isPlan = args.prompt.schemaName === 'chat_query_plan'
      const content = isPlan ? plans[planIndex++] : answer
      const check = args.validate(content)
      if (!check.ok) throw new OpenAIError('parse', check.message, { reason: 'parse' })
      return {
        content,
        model: args.model,
        promptTokens: isPlan ? 100 : 400,
        completionTokens: isPlan ? 10 : 60,
      }
    },
    ...over,
  })
  return { deps, calls, reads }
}

function ledgerReadOf(call: PromptCall) {
  return JSON.parse(call.prompt.user.match(/<ledger_read>\n(.+)\n<\/ledger_read>/)![1]) as Record<
    string,
    unknown
  >
}

describe('chat_turn gates (unchanged by the server-side read)', () => {
  it('AI_CHAT_ENABLED 미설정 → flag_off (claim·provider 전, 옵트아웃 조회 전)', async () => {
    let settingsLookups = 0
    const { deps } = chatHarness([], {
      aiChatEnabledEnv: undefined,
      isInAppAiEnabled: async () => {
        settingsLookups++
        return true
      },
    })
    const res = await postJson(chatBody(), deps)
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('flag_off')
    expect(settingsLookups).toBe(0)
    expect(deps.claims).toBe(0)
    expect(deps.openAiCalls).toBe(0)
  })

  it('literal "true" 외 → flag_off; 전역 플래그 off면 chat도 off; 다른 feature는 영향 없음', async () => {
    for (const value of ['false', '1', 'yes', '']) {
      const res = await postJson(chatBody(), chatHarness([], { aiChatEnabledEnv: value }).deps)
      expect((await res.json()).code).toBe('flag_off')
    }
    const global = await postJson(chatBody(), makeDeps({ aiFeaturesEnabledEnv: 'false' }))
    expect((await global.json()).code).toBe('flag_off')
    const other = await postJson(baseNlBody(), makeDeps({ aiChatEnabledEnv: undefined }))
    expect(other.status).toBe(200)
  })

  it('옵트아웃 → forbidden; 최소 역할은 viewer', async () => {
    const optedOut = chatHarness([], { isInAppAiEnabled: async () => false })
    const res = await postJson(chatBody(), optedOut.deps)
    expect((await res.json()).code).toBe('forbidden')
    expect(optedOut.deps.claims).toBe(0)

    const roles: string[] = []
    const { deps } = chatHarness([{ ranges: [], categories: [] }], {
      isLedgerMember: async (_u, _l, role) => {
        roles.push(role)
        return true
      },
    })
    expect((await postJson(chatBody(), deps)).status).toBe(200)
    expect(roles).toEqual(['viewer'])
    expect(FEATURE_MIN_ROLE.chat_turn).toBe('viewer')
  })

  it('messages > 12, content > 500자, 마지막 assistant → validation (claim·provider 없음)', async () => {
    const tooMany = Array.from({ length: CHAT_TURN_LIMITS.messagesMax + 1 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `m${i}`,
    }))
    const tooLong = [{ role: 'user', content: 'ㄱ'.repeat(CHAT_TURN_LIMITS.contentMax + 1) }]
    const assistantLast = [
      { role: 'user', content: '안녕' },
      { role: 'assistant', content: '무엇을 도와드릴까요?' },
    ]
    for (const messages of [tooMany, tooLong, assistantLast]) {
      const { deps } = chatHarness([])
      const res = await postJson(chatBody(messages), deps)
      expect((await res.json()).code).toBe('validation')
      expect(deps.claims).toBe(0)
      expect(deps.openAiCalls).toBe(0)
    }
  })

  it('폐기된 클라이언트 스냅샷(context)을 보내면 validation — 근거로 오인되지 않게', async () => {
    const { deps } = chatHarness([])
    const body = chatBody()
    const res = await postJson({ ...body, input: { ...body.input, context: { months: [] } } }, deps)
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('validation')
    expect(deps.claims).toBe(0)
  })

  it('quota 초과 → 429 (provider·ledger read 없음)', async () => {
    const { deps, reads } = chatHarness([], {
      claimQuota: async () => ({ ok: false, reason: 'daily' }),
    })
    const res = await postJson(chatBody(), deps)
    expect(res.status).toBe(429)
    expect(deps.openAiCalls).toBe(0)
    expect(reads).toHaveLength(0)
  })
})

describe('chat_turn: questions answered from server-side ledger reads', () => {
  it('“작년 월별 식비는?” → 2025 12개월을 읽고, 실제 조회 범위를 scope로 돌려준다', async () => {
    const { deps, calls, reads } = chatHarness([
      { ranges: [{ start: '2025-01', end: '2025-12' }], categories: ['식비'] },
    ])
    const res = await postJson(chatBody(), deps)
    expect(res.status).toBe(200)
    const json = await res.json()

    expect(reads).toEqual([
      {
        months: Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}`),
        today: '2026-12-01',
      },
    ])
    expect(json.result).toEqual({
      reply: '답변입니다.',
      scope: {
        kind: 'ledger',
        asOf: '2026-12-01',
        ranges: [{ start: '2025-01', end: '2025-12' }],
        categories: ['식비'],
        adjusted: false,
        incompleteMonths: [],
      },
    })
    expect(validateFeatureResult('chat_turn', json.result).ok).toBe(true)

    // The answer call sees real per-month figures summed by the server.
    const read = ledgerReadOf(calls[1]) as {
      조회기간: {
        요청카테고리: { 합계: string; 월별: { 월: string; 금액: string; 목표: string }[] }[]
      }[]
    }
    const food = read.조회기간[0].요청카테고리[0]
    expect(food.월별[0]).toEqual({
      월: '2025-01',
      금액: '₩10,000',
      목표: '₩500,000',
      남은금액: '₩490,000',
    })
    expect(food.월별[11].금액).toBe('₩120,000')
    expect(food.합계).toBe('₩780,000')
  })

  it('“그럼 재작년은?” 후속 질문 → 대화를 받은 plan이 2024를 고르고, 2024만 읽는다', async () => {
    const { deps, calls, reads } = chatHarness([
      { ranges: [{ start: '2024-01', end: '2024-12' }], categories: ['식비'] },
    ])
    const res = await postJson(
      chatBody([
        { role: 'user', content: '작년 월별 식비는?' },
        { role: 'assistant', content: '2025년 식비는 1월 ₩10,000 …' },
        { role: 'user', content: '그럼 재작년은?' },
      ]),
      deps,
    )
    const json = await res.json()
    expect(json.result.scope.ranges).toEqual([{ start: '2024-01', end: '2024-12' }])
    expect(reads[0].months[0]).toBe('2024-01')
    expect(reads[0].months).toHaveLength(12)
    // The planner received the whole conversation to resolve "그럼".
    expect(calls[0].prompt.user).toContain('작년 월별 식비는?')
    expect(calls[0].prompt.user).toContain('그럼 재작년은?')
    expect(calls[0].prompt.user).toContain('"기준일":"2026-12-01"')
  })

  it('플래너가 미래·창 밖까지 요청하면 서버가 잘라서 읽고 adjusted로 알린다', async () => {
    const { deps, reads } = chatHarness([
      { ranges: [{ start: '2026-06', end: '2027-03' }], categories: [] },
    ])
    const json = await (await postJson(chatBody(), deps)).json()
    expect(json.result.scope).toMatchObject({
      kind: 'ledger',
      ranges: [{ start: '2026-06', end: '2026-12' }],
      adjusted: true,
    })
    expect(reads[0].months.at(-1)).toBe('2026-12')
  })

  it('조회 창 밖만 요청 → 읽지 않고 none/out_of_window, 답변은 그 사실을 안내할 자료로 받는다', async () => {
    const { deps, calls, reads } = chatHarness([
      { ranges: [{ start: '2015-01', end: '2015-12' }], categories: [] },
    ])
    const json = await (await postJson(chatBody(), deps)).json()
    expect(reads).toHaveLength(0)
    expect(json.result.scope).toEqual({ kind: 'none', reason: 'out_of_window' })
    expect(ledgerReadOf(calls[1])).toMatchObject({
      조회여부: false,
      사유: '조회가능범위밖',
      조회가능범위: '2022-01 ~ 2026-12',
    })
  })

  it('장부가 필요 없는 질문 → 읽지 않고 none/not_needed', async () => {
    const { deps, reads } = chatHarness([{ ranges: [], categories: [] }])
    const json = await (await postJson(chatBody([{ role: 'user', content: '안녕?' }]), deps)).json()
    expect(reads).toHaveLength(0)
    expect(json.result.scope).toEqual({ kind: 'none', reason: 'not_needed' })
  })

  it('모델이 answer에 scope를 지어내도 응답 scope는 서버가 실행한 조회만 반영', async () => {
    const { deps } = chatHarness(
      [{ ranges: [{ start: '2025-01', end: '2025-12' }], categories: [] }],
      {},
      { reply: '답변', scope: { kind: 'ledger', ranges: [{ start: '2010-01', end: '2026-12' }] } },
    )
    const json = await (await postJson(chatBody(), deps)).json()
    expect(json.result.scope.ranges).toEqual([{ start: '2025-01', end: '2025-12' }])
  })

  it('viewer가 미반영 고정 항목이 있는 달을 읽으면 scope.incompleteMonths로 드러난다', async () => {
    const { deps } = chatHarness(
      [{ ranges: [{ start: '2025-01', end: '2025-03' }], categories: [] }],
      {
        readChatLedgerMonths: async (_l, months) => ({
          rows: fakeLedgerRows(months),
          incompleteMonths: ['2025-02'],
        }),
      },
    )
    const json = await (await postJson(chatBody(), deps)).json()
    expect(json.result.scope.incompleteMonths).toEqual(['2025-02'])
  })
})

describe('chat_turn: billing across two provider calls', () => {
  it('정상 턴: 비캐시, claim 1회 → plan+answer 2회 → 합산 usage로 settle', async () => {
    const settled: number[][] = []
    let estimate = 0
    const { deps } = chatHarness([{ ranges: [], categories: [] }], {
      claimQuota: async (_u, _f, tokenEstimate) => {
        estimate = tokenEstimate
        return {
          ok: true as const,
          remaining_daily: 1,
          remaining_monthly: 1,
          remaining_tokens_month: 1,
          day: '2026-12-01',
        }
      },
      settleQuota: async (_u, _f, prompt, completion) => {
        settled.push([prompt, completion])
      },
    })
    const res = await postJson(chatBody(), deps)
    expect(res.status).toBe(200)
    expect((await res.json()).cached).toBe(false)
    expect(CACHEABLE_FEATURES.has('chat_turn')).toBe(false)
    expect(deps.claims).toBe(1)
    expect(deps.openAiCalls).toBe(2)
    expect(settled).toEqual([[500, 70]])
    // Reasoning is reserved once per provider call.
    expect(estimate).toBe(TOKEN_ESTIMATE.chat_turn + 2 * REASONING_ESTIMATE_TOKENS.low)
  })

  it('plan 호출은 턴 deadline의 절반 이하, answer는 남은 시간', async () => {
    const { deps, calls } = chatHarness([{ ranges: [], categories: [] }])
    await postJson(chatBody(), deps)
    expect(calls[0].deadlineMs).toBeLessThanOrEqual(chatTurnDeadlineMsFor('low') / 2)
    expect(calls[1].deadlineMs).toBe(chatTurnDeadlineMsFor('low'))
    expect(calls[1].deadlineMs).toBeLessThanOrEqual(CHAT_TURN_DEADLINE_CEILING_MS)
  })

  it('plan 뒤 ledger read 실패 → 502 upstream, plan usage로 settle(환불 아님), audit ledger_read', async () => {
    const audits: Record<string, unknown>[] = []
    const settled: number[][] = []
    const { deps } = chatHarness(
      [{ ranges: [{ start: '2025-01', end: '2025-12' }], categories: [] }],
      {
        readChatLedgerMonths: async () => {
          throw new Error('42501 Not a member of this ledger')
        },
        settleQuota: async (_u, _f, p, c) => {
          settled.push([p, c])
        },
        logAudit: (e) => audits.push(e as unknown as Record<string, unknown>),
      },
    )
    const res = await postJson(chatBody(), deps)
    expect(res.status).toBe(502)
    expect((await res.json()).code).toBe('upstream')
    expect(deps.openAiCalls).toBe(1)
    expect(settled).toEqual([[100, 10]])
    expect(deps.refunds).toBe(0)
    expect(audits.at(-1)).toMatchObject({ ok: false, upstream_reason: 'ledger_read' })
  })

  it('RPC가 예상 밖 모양을 주면 그 숫자로 답하지 않고 upstream', async () => {
    const { deps } = chatHarness(
      [{ ranges: [{ start: '2025-01', end: '2025-01' }], categories: [] }],
      { readChatLedgerMonths: async () => ({ rows: [{ month: '2025-01', amount: -1 }] }) },
    )
    const res = await postJson(chatBody(), deps)
    expect((await res.json()).code).toBe('upstream')
    expect(deps.openAiCalls).toBe(1)
  })

  it('answer 실패 → plan+answer 청구분 합산으로 settle', async () => {
    const settled: number[][] = []
    const { deps } = chatHarness([{ ranges: [], categories: [] }], {
      settleQuota: async (_u, _f, p, c) => {
        settled.push([p, c])
      },
    })
    const inner = deps.callOpenAIPrompt
    deps.callOpenAIPrompt = async (args) => {
      if (args.prompt.schemaName === 'chat_turn_result') {
        throw new OpenAIError('upstream', 'incomplete', {
          reason: 'incomplete',
          usage: { promptTokens: 400, completionTokens: 900 },
        })
      }
      return inner(args)
    }
    const res = await postJson(chatBody(), deps)
    expect((await res.json()).code).toBe('upstream')
    expect(settled).toEqual([[500, 910]])
  })

  it('카테고리 조회 실패(아직 청구 전) → refund', async () => {
    const { deps } = chatHarness([], {
      listChatCategories: async () => {
        throw new Error('network')
      },
    })
    const res = await postJson(chatBody(), deps)
    expect((await res.json()).code).toBe('upstream')
    expect(deps.openAiCalls).toBe(0)
    expect(deps.refunds).toBe(1)
    expect(deps.settles).toBe(0)
  })

  it('plan 형식 오류(YYYY-MM 아님)는 parse — 잘못된 범위로 읽지 않는다', async () => {
    const { deps, reads } = chatHarness([
      { ranges: [{ start: '작년', end: '2025-12' }], categories: [] },
    ])
    const res = await postJson(chatBody(), deps)
    expect((await res.json()).code).toBe('parse')
    expect(reads).toHaveLength(0)
  })
})

describe('chat_turn result validation', () => {
  const scope = { kind: 'none', reason: 'not_needed' }
  it('reply: 빈 문자열·초과 길이 거부; scope 누락·위조 거부', () => {
    expect(validateFeatureResult('chat_turn', { reply: '', scope }).ok).toBe(false)
    expect(validateFeatureResult('chat_turn', { reply: '   ', scope }).ok).toBe(false)
    expect(
      validateFeatureResult('chat_turn', {
        reply: 'a'.repeat(CHAT_TURN_LIMITS.replyMax + 1),
        scope,
      }).ok,
    ).toBe(false)
    expect(validateFeatureResult('chat_turn', { reply: '네, 가능합니다.', scope }).ok).toBe(true)
    expect(validateFeatureResult('chat_turn', { reply: '네' }).ok).toBe(false)
    expect(
      validateFeatureResult('chat_turn', {
        reply: '네',
        scope: {
          kind: 'ledger',
          asOf: '2026-12-01',
          ranges: [],
          categories: [],
          adjusted: false,
          incompleteMonths: [],
        },
      }).ok,
    ).toBe(false)
  })
})
