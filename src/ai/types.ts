/**
 * Client ↔ Edge `ai-gateway` contract (docs/4 §7.1–7.2, §4.8.4).
 * Keep in sync with `supabase/functions/ai-gateway/{types,config,validate}.ts`.
 */

import type { ChatMessage } from '../domain/ai/chatTurn'
import type { FundType } from '../domain/fundType'
import type { MonthSummary } from '../domain/monthSummary'
import type { ExpenseStatus, SavingStatus } from '../domain/types'

// ── Feature ids ──────────────────────────────────────────────────────────────

export type AiFeature =
  | 'nl_txn_parse'
  | 'category_suggest'
  | 'month_insight'
  | 'period_explain'
  | 'month_close_narrative'
  | 'budget_recommend'
  | 'chat_turn'

export const AI_FEATURES: readonly AiFeature[] = [
  'nl_txn_parse',
  'category_suggest',
  'month_insight',
  'period_explain',
  'month_close_narrative',
  'budget_recommend',
  'chat_turn',
] as const

/** Cacheable features require `dataVersionHash`; hit skips quota claim. */
export const CACHEABLE_FEATURES: ReadonlySet<AiFeature> = new Set([
  'month_insight',
  'period_explain',
  'month_close_narrative',
])

export function isAiFeature(value: unknown): value is AiFeature {
  return typeof value === 'string' && (AI_FEATURES as readonly string[]).includes(value)
}

// ── Privacy / provider consent ───────────────────────────────────────────────

/**
 * Disclosure/provider revision the user must have accepted for in-app AI to be
 * treated as enabled. Mirror `AI_DISCLOSURE_VERSION` in
 * `supabase/functions/ai-gateway/config.ts`.
 *
 * Bump when the named foreign processor or disclosure material changes (e.g.
 * xAI → OpenAI). Existing `in_app_ai_enabled = true` rows with a different
 * version are treated as opted out until the user re-enables under the new copy.
 */
export const AI_DISCLOSURE_VERSION = 'openai-1' as const

// ── Error codes (Edge contract) ──────────────────────────────────────────────

export type AiErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'quota_exceeded'
  | 'flag_off'
  | 'validation'
  | 'upstream'
  | 'parse'

export const AI_ERROR_CODES: readonly AiErrorCode[] = [
  'unauthorized',
  'forbidden',
  'quota_exceeded',
  'flag_off',
  'validation',
  'upstream',
  'parse',
] as const

export function isAiErrorCode(value: unknown): value is AiErrorCode {
  return typeof value === 'string' && (AI_ERROR_CODES as readonly string[]).includes(value)
}

// ── Payload hard limits (docs/4 §4.8.4) — mirror Edge for client pre-checks ──

export const AI_LIMITS = {
  rawBodyMaxBytes: 32 * 1024,
  nlTxnParse: {
    textMax: 200,
    categoriesMax: 80,
    categoryNameMax: 40,
  },
  categorySuggest: {
    memoMax: 200,
    categoriesMax: 80,
  },
  monthInsight: {
    achievementsMax: 40,
    paceMax: 40,
    topExpensesMax: 5,
  },
  periodExplain: {
    periodKeyMax: 32,
    monthsMax: 12,
    topCategoriesMax: 5,
    topCategoriesNameMax: 40,
    categoryChangesMax: 5,
  },
  monthCloseNarrative: {
    findingsMax: 40,
  },
  budgetRecommend: {
    categoriesMax: 80,
  },
  chatTurn: {
    messagesMax: 12,
    contentMax: 500,
    replyMax: 1200,
  },
  dataVersionHashMax: 128,
} as const

// ── Envelope ─────────────────────────────────────────────────────────────────

export interface AiGatewayRequest {
  feature: AiFeature
  ledgerId: string
  /** Feature-specific payload; never include secrets or raw ledger dumps beyond caps. */
  input: unknown
  /** Client-computed hash for cacheable features (Edge rejects missing hash). */
  dataVersionHash?: string
}

export interface AiGatewayOkResponse<T = unknown> {
  ok: true
  feature: AiFeature
  result: T
  model: string
  usage: { promptTokens: number; completionTokens: number }
  quota: { remainingDaily: number; remainingMonthly: number }
  cached?: boolean
}

export interface AiGatewayErrorBody {
  ok: false
  code: AiErrorCode
  message: string
}

export type AiGatewayResponse<T = unknown> = AiGatewayOkResponse<T> | AiGatewayErrorBody

// ── Feature payloads (docs/4 §7.2) ───────────────────────────────────────────

export interface NlTxnParseInput {
  text: string
  today: string // YYYY-MM-DD
  categories: { id: string; name: string; type: FundType }[]
}

export interface NlTxnParseResult {
  draft: {
    amount: number | null
    type: FundType | null
    categoryName: string | null
    date: string | null
    memo: string | null
  }
  confidence: 'high' | 'medium' | 'low'
  warnings: string[]
}

export interface MonthInsightInput {
  month: string // YYYY-MM
  summary: MonthSummary
  /** Σ of every 지출 category budget for the month; 0 when nothing is budgeted. */
  totalExpenseBudget: number
  achievements: {
    name: string
    type: 'expense' | 'saving'
    target: number
    actual: number
    status: ExpenseStatus | SavingStatus
  }[]
  /**
   * Present only while the month is in progress — the model needs elapsed time to
   * read month-to-date totals correctly (on day 3 a single fixed payment dominates
   * every composition figure). Absent ⇒ the month is closed.
   */
  progress?: { asOf: string; dayOfMonth: number; daysInMonth: number }
  pace?: {
    name: string
    remainingBudget: number
    daysRemaining: number
    dailyAllowance: number
    status: ExpenseStatus
  }[]
  topExpenses: { name: string; amount: number; pct: number }[]
}

export interface MonthInsightResult {
  bullets: string[]
  groundedMonth: string
}

/**
 * Bump when the Edge `month_insight` system prompt changes in a way that should
 * invalidate `ai_insight_cache` rows (hash is client-computed from input only
 * otherwise, so a prompt-only deploy would keep serving stale bullets for TTL).
 * Included in the client hash payload only — never sent as gateway `input`.
 */
export const MONTH_INSIGHT_PROMPT_REV = 13

/**
 * Bump when the Edge `month_close_narrative` prompt or output contract changes.
 * Included in the client hash payload only so prompt-only deploys cannot reuse
 * stale `ai_insight_cache` rows.
 */
export const MONTH_CLOSE_NARRATIVE_PROMPT_REV = 2

export interface MonthCloseNarrativeInput {
  month: string
  needsCheck: { kind: string; label: string }[]
  forReference: { kind: string; label: string }[]
  truncated: boolean
}

export interface MonthCloseNarrativeResult {
  summary: string
  actions: string[]
  groundedMonth: string
}

/**
 * Bump when the Edge `period_explain` prompt or output contract changes.
 * Included in client hash payload so prompt-only deploys invalidate stale cache rows.
 */
export const PERIOD_EXPLAIN_PROMPT_REV = 3

export interface PeriodExplainInput {
  periodKey: string
  progress?: { asOf: string; dayOfMonth: number; daysInMonth: number }
  months: {
    month: string
    income: number
    expense: number
    saving: number
    investment: number
    balance: number
  }[]
  topCategories?: { name: string; amount: number; pct: number }[]
  categoryChanges?: {
    name: string
    previousAmount: number
    latestAmount: number
    delta: number
    deltaPct: number
  }[]
}

export interface PeriodExplainResult {
  bullets: string[]
  periodKey: string
}

// ── chat_turn (docs/4 §5.4, §4.8.4) ─────────────────────────────────────────

/**
 * The client sends the conversation only. The Edge plans which months the
 * question needs, reads those aggregates from the ledger with the caller's JWT,
 * and answers from them — no client-built snapshot travels with a turn.
 */
export interface ChatTurnInput {
  /** ≤ 12, each ≤ 500 chars, last one `user` — send `appendUserTurn(...).wire`. */
  messages: ChatMessage[]
}

/** Inclusive month range, `YYYY-MM`; `start <= end`. */
export interface ChatQueryRange {
  start: string
  end: string
}

/**
 * What the Edge actually read to produce one reply — built by the server from
 * the executed query, never by the model, so it can be shown as the answer's
 * provenance. Mirror of `ChatQueryScope` in `supabase/functions/ai-gateway/chat.ts`.
 */
export type ChatQueryScope =
  | {
      kind: 'none'
      /** `not_needed`: the question needs no ledger figures. `out_of_window`: every requested month was outside the readable window. */
      reason: 'not_needed' | 'out_of_window'
    }
  | {
      kind: 'ledger'
      /** KST day the read was cut at (`YYYY-MM-DD`); the current month is month-to-date. */
      asOf: string
      /** Executed ranges after clamping, in the order the question asked for them. */
      ranges: ChatQueryRange[]
      /** Category names the read was narrowed to (exact ledger names); empty = whole ledger. */
      categories: string[]
      /** True when the requested range was clamped, shortened, or partly dropped. */
      adjusted: boolean
      /** Months (`YYYY-MM`) where active recurring items are not materialized yet; the chat read never materializes them itself. */
      incompleteMonths: string[]
    }

export interface ChatTurnResult {
  reply: string
  scope: ChatQueryScope
}
