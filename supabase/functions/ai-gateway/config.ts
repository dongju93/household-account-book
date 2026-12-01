/**
 * Feature matrix, hard limits, and model defaults for ai-gateway.
 * Spec: docs/4 §4.5.1, §4.6, §4.8.1, §4.8.4
 */

export const RAW_BODY_MAX_BYTES = 32 * 1024
export const OPENAI_BASE_URL = 'https://api.openai.com/v1'
export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const CACHE_TRIM_KEEP = 20

/**
 * Disclosure/provider revision required for effective in-app AI opt-in.
 * Keep in sync with `AI_DISCLOSURE_VERSION` in `src/ai/types.ts`.
 * Bump when the named foreign processor or disclosure material changes.
 */
export const AI_DISCLOSURE_VERSION = 'openai-1'

/** True only when the stored flag is on and disclosure matches the current revision. */
export function isEffectiveInAppAiOptIn(
  enabled: boolean | null | undefined,
  disclosureVersion: string | null | undefined,
): boolean {
  return enabled === true && disclosureVersion === AI_DISCLOSURE_VERSION
}

/**
 * Reasoning effort accepted by `OPENAI_REASONING_EFFORT`.
 * Mirrors the Responses API enum (`none` … `max`); the API notes not every
 * reasoning model supports every value, so a rejected value surfaces as
 * `upstream` HTTP 400 rather than being caught here.
 */
export const OPENAI_REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const
export type OpenAIReasoningEffort = (typeof OPENAI_REASONING_EFFORTS)[number]

export type AiFeature =
  | 'nl_txn_parse'
  | 'category_suggest'
  | 'month_insight'
  | 'period_explain'
  | 'month_close_narrative'
  | 'budget_recommend'
  | 'chat_turn'

export type MinRole = 'viewer' | 'editor' | 'owner'

export const AI_FEATURES: readonly AiFeature[] = [
  'nl_txn_parse',
  'category_suggest',
  'month_insight',
  'period_explain',
  'month_close_narrative',
  'budget_recommend',
  'chat_turn',
] as const

/** Minimum ledger role per feature (§4.5.1). */
export const FEATURE_MIN_ROLE: Record<AiFeature, MinRole> = {
  nl_txn_parse: 'editor',
  category_suggest: 'editor',
  budget_recommend: 'editor',
  month_insight: 'viewer',
  period_explain: 'viewer',
  month_close_narrative: 'viewer',
  chat_turn: 'viewer',
}

/** Cacheable features: hit skips quota claim (§4.4, §4.8.5). */
export const CACHEABLE_FEATURES: ReadonlySet<AiFeature> = new Set([
  'month_insight',
  'period_explain',
  'month_close_narrative',
])

/**
 * Pre-claim token estimate for the prompt + visible completion (§4.8.1).
 * Not the reservation itself — reasoning spend is added by `tokenEstimateFor`.
 */
export const TOKEN_ESTIMATE: Record<AiFeature, number> = {
  nl_txn_parse: 500,
  category_suggest: 300,
  month_insight: 750,
  period_explain: 1000,
  month_close_narrative: 650,
  budget_recommend: 800,
  // Two calls per turn: plan (~1.5k in incl. category list, ~0.2k out) +
  // answer (~3k in incl. the ledger read, ~0.4k out).
  chat_turn: 5000,
}

/**
 * Visible (non-reasoning) output each feature's JSON result needs.
 * Never send this as `max_output_tokens` — use `maxOutputTokensFor`.
 */
export const VISIBLE_OUTPUT_TOKENS: Record<AiFeature, number> = {
  nl_txn_parse: 400,
  category_suggest: 300,
  month_insight: 500,
  period_explain: 600,
  month_close_narrative: 500,
  budget_recommend: 500,
  chat_turn: 800,
}

/**
 * Reasoning headroom added on top of the visible budget, per effort.
 *
 * The Responses API counts reasoning tokens against `max_output_tokens`, so a
 * budget sized for the visible JSON alone gets consumed during reasoning and
 * returns `status:"incomplete"` (`reason:"max_output_tokens"`) with **no**
 * output — after the provider already billed input + reasoning tokens. OpenAI
 * advises reserving ≥25k tokens for reasoning + output.
 *
 * This is a ceiling, not an allocation: unused headroom is never generated and
 * never billed. Cost is bounded by the quota system, not by this number.
 */
export const REASONING_HEADROOM_TOKENS: Record<OpenAIReasoningEffort, number> = {
  none: 0,
  minimal: 1_000,
  low: 4_000,
  medium: 8_000,
  high: 16_000,
  xhigh: 25_000,
  max: 32_000,
}

/**
 * Typical reasoning spend reserved at claim time, per effort.
 * Lower than the headroom ceiling on purpose: this is the expected case, and
 * `settle_ai_quota` replaces it with actuals once the response lands.
 */
export const REASONING_ESTIMATE_TOKENS: Record<OpenAIReasoningEffort, number> = {
  none: 0,
  minimal: 250,
  low: 1_000,
  medium: 2_000,
  high: 4_000,
  xhigh: 6_000,
  max: 8_000,
}

/**
 * The only supported way to compute `max_output_tokens` for a request.
 * Takes the effort because the wire budget is meaningless without it.
 */
export function maxOutputTokensFor(feature: AiFeature, effort: OpenAIReasoningEffort): number {
  return VISIBLE_OUTPUT_TOKENS[feature] + REASONING_HEADROOM_TOKENS[effort]
}

/**
 * Provider calls one gateway request makes. `chat_turn` plans its ledger read
 * in one call and answers in a second, and each call reasons separately — so
 * the reasoning reservation scales with the call count.
 */
export const MODEL_CALLS_PER_REQUEST: Record<AiFeature, number> = {
  nl_txn_parse: 1,
  category_suggest: 1,
  month_insight: 1,
  period_explain: 1,
  month_close_narrative: 1,
  budget_recommend: 1,
  chat_turn: 2,
}

/** The only supported way to compute the pre-call quota reservation. */
export function tokenEstimateFor(feature: AiFeature, effort: OpenAIReasoningEffort): number {
  return (
    TOKEN_ESTIMATE[feature] + REASONING_ESTIMATE_TOKENS[effort] * MODEL_CALLS_PER_REQUEST[feature]
  )
}

/**
 * Wall-clock budget for one `callOpenAIStructured` call, per effort.
 *
 * The deadline belongs to the same decision as `REASONING_HEADROOM_TOKENS`: a
 * flat timeout permits a token budget the gateway will never wait for. At
 * `high` the wire budget is ~16.5k tokens, which no model emits inside 20s, so
 * every request that actually used its reasoning allowance aborted as
 * `upstream`/`timeout` after the provider had already started billing.
 *
 * This is the budget for the whole call including the parse retry, not per
 * attempt — see `callOpenAIStructured`.
 *
 * Ceiling: Supabase returns 504 if the function has not responded within 150s
 * (CPU time is capped separately at 2s but excludes time awaiting `fetch`), so
 * the largest value here must leave room for the auth/quota/cache round trips
 * around the call — measured at roughly one second.
 */
export const REQUEST_DEADLINE_MS: Record<OpenAIReasoningEffort, number> = {
  none: 20_000,
  minimal: 25_000,
  low: 35_000,
  medium: 50_000,
  high: 75_000,
  xhigh: 100_000,
  max: 120_000,
}

/** The only supported way to build the request deadline. */
export function requestDeadlineMsFor(effort: OpenAIReasoningEffort): number {
  return REQUEST_DEADLINE_MS[effort]
}

/**
 * Whole-turn wall clock for `chat_turn` (plan call + ledger read + answer call).
 * Two per-call budgets, capped below Supabase's 150s gateway timeout with room
 * for the auth/quota round trips and the ledger RPC around the two calls.
 */
export const CHAT_TURN_DEADLINE_CEILING_MS = 140_000

export function chatTurnDeadlineMsFor(effort: OpenAIReasoningEffort): number {
  return Math.min(2 * REQUEST_DEADLINE_MS[effort], CHAT_TURN_DEADLINE_CEILING_MS)
}

/** Visible output of the chat plan call (a few month ranges + category names). */
export const CHAT_PLAN_VISIBLE_OUTPUT_TOKENS = 300

/** `max_output_tokens` for the plan call; the answer call uses `maxOutputTokensFor('chat_turn', …)`. */
export function chatPlanMaxOutputTokensFor(effort: OpenAIReasoningEffort): number {
  return CHAT_PLAN_VISIBLE_OUTPUT_TOKENS + REASONING_HEADROOM_TOKENS[effort]
}

export function isAiFeature(value: unknown): value is AiFeature {
  return typeof value === 'string' && (AI_FEATURES as readonly string[]).includes(value)
}

/** Parse the required reasoning effort at the environment boundary. */
export function parseOpenAIReasoningEffort(value: string): OpenAIReasoningEffort {
  const effort = value.trim()
  if (!(OPENAI_REASONING_EFFORTS as readonly string[]).includes(effort)) {
    throw new Error(
      `OPENAI_REASONING_EFFORT must be one of: ${OPENAI_REASONING_EFFORTS.join(', ')}`,
    )
  }
  return effort as OpenAIReasoningEffort
}

/** Only the literal string "true" opens a paid path; missing/malformed fails closed. */
function isTrueFlag(envValue: string | undefined | null): boolean {
  return (envValue ?? '').trim().toLowerCase() === 'true'
}

/** Global kill switch: only explicit "true" enables paid calls (dark launch safe). */
export function isAiFeaturesEnabled(envValue: string | undefined | null): boolean {
  return isTrueFlag(envValue)
}

/**
 * Separate rollout flag for `chat_turn` (`AI_CHAT_ENABLED`; docs/4 §13 step 6,
 * Key Decision 15). Chat is the one multi-turn, per-message-billed feature and
 * the spec keeps it dark longer than P0, so `AI_FEATURES_ENABLED=true` alone
 * never enables it. Checked after the global flag and before opt-out/claim, so
 * a refused chat call neither consumes quota nor reveals membership.
 */
export function isAiChatEnabled(envValue: string | undefined | null): boolean {
  return isTrueFlag(envValue)
}

/**
 * `chat_turn` hard limits (docs/4 §4.8.4, §5.4). The first three mirror
 * `AI_LIMITS.chatTurn` in `src/ai/types.ts`. `replyMax` bounds the model's
 * visible answer so a runaway reply is rejected as `parse` instead of rendered.
 *
 * The query limits bound what one turn may read server-side:
 * - `lookbackMonths`: oldest readable month is current − (lookbackMonths − 1).
 *   60 covers "재작년" and multi-year comparisons without opening the whole history.
 * - `queryMonthsMax`: distinct months read per turn (also enforced by the
 *   `chat_ledger_months` RPC). 24 = two full years side by side.
 * - `queryRangesMax` / `queryCategoriesMax`: plan schema caps.
 * - `plannerCategoriesMax`: category names offered to the planner.
 */
export const CHAT_TURN_LIMITS = {
  messagesMax: 12,
  contentMax: 500,
  replyMax: 1200,
  lookbackMonths: 60,
  queryMonthsMax: 24,
  queryRangesMax: 3,
  queryCategoriesMax: 5,
  plannerCategoriesMax: 120,
} as const
