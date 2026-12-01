/**
 * `chat_turn`: plan → server-side ledger read → answer.
 *
 * The client sends only the conversation. Phase 1 asks the model which months
 * (and categories) the last question needs; the server clamps that plan to the
 * readable window and reads exactly those months through the
 * `chat_ledger_months` RPC with the caller's JWT; phase 2 answers from the read.
 *
 * Numbers never come from the model: every figure in the answer prompt is
 * summed here from the RPC rows, and the `scope` returned to the client is
 * built from the *executed* query — the model cannot claim a range it did not
 * read, and a clamped request is reported as such.
 *
 * Pure apart from the injected `ChatTurnDeps`, so the whole flow runs under
 * plain Vitest.
 */

import {
  CHAT_TURN_LIMITS,
  chatPlanMaxOutputTokensFor,
  chatTurnDeadlineMsFor,
  maxOutputTokensFor,
  type OpenAIReasoningEffort,
} from './config.ts'
import { OpenAIError, type OpenAIUsage } from './openai.ts'
import { chatAnswerPrompt, chatPlanPrompt, formatWonKrw, type FeaturePrompt } from './schemas.ts'
import { FUND_TYPES, type FundType, type OpenAIResult } from './types.ts'
import {
  parseChatPlan,
  validateChatReply,
  type ChatQueryPlan,
  type ChatTurnInput,
  type ResultValidation,
} from './validate.ts'

// ── Contract (mirror of `ChatQueryScope` in src/ai/types.ts) ─────────────────

export interface ChatQueryRange {
  start: string
  end: string
}

export type ChatQueryScope =
  | { kind: 'none'; reason: 'not_needed' | 'out_of_window' }
  | {
      kind: 'ledger'
      asOf: string
      ranges: ChatQueryRange[]
      categories: string[]
      adjusted: boolean
      incompleteMonths: string[]
    }

export interface ChatTurnResult {
  reply: string
  scope: ChatQueryScope
}

export interface ChatCategoryRef {
  name: string
  type: FundType
}

// ── Year-month arithmetic ────────────────────────────────────────────────────

/** Months since year 0 — makes range clamping plain integer comparison. */
function monthIndex(ym: string): number {
  return Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1
}

function monthFromIndex(i: number): string {
  return `${String(Math.floor(i / 12)).padStart(4, '0')}-${String((i % 12) + 1).padStart(2, '0')}`
}

/** KST calendar day for an epoch ms (Korea has no DST, so a fixed +9h is exact). */
export function kstToday(nowMs: number): string {
  return new Date(nowMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

export function readableWindow(today: string): { oldest: string; current: string } {
  const current = today.slice(0, 7)
  return {
    current,
    oldest: monthFromIndex(monthIndex(current) - (CHAT_TURN_LIMITS.lookbackMonths - 1)),
  }
}

// ── Plan → executable query ──────────────────────────────────────────────────

export type ResolvedChatQuery =
  | { kind: 'none'; reason: 'not_needed' | 'out_of_window'; unmatchedCategories: string[] }
  | {
      kind: 'ledger'
      ranges: ChatQueryRange[]
      /** Distinct months across `ranges`, ascending — exactly what the RPC reads. */
      months: string[]
      categories: string[]
      unmatchedCategories: string[]
      adjusted: boolean
    }

function normalizeName(name: string): string {
  return name.replace(/\s+/g, '').toLowerCase()
}

/**
 * Clamp the model's plan to what one turn may read:
 * - each range to [oldest readable month, current month] (future months have
 *   no spending yet; older ones are outside the lookback);
 * - the total to `queryMonthsMax`, keeping the newest months of a range that
 *   overflows, and dropping ranges once the budget is spent;
 * - category names to the ledger's own names (exact, then ignoring spaces/case).
 *
 * Any clamp sets `adjusted` so both the answer and the UI say the read was
 * narrower than asked. A reversed range is a model slip, not a request, and is
 * swapped silently.
 */
export function resolveChatQuery(
  plan: ChatQueryPlan,
  context: { today: string; categories: readonly ChatCategoryRef[] },
): ResolvedChatQuery {
  const byExact = new Map(context.categories.map((c) => [c.name, c.name]))
  const byLoose = new Map(context.categories.map((c) => [normalizeName(c.name), c.name]))
  const categories: string[] = []
  const unmatchedCategories: string[] = []
  for (const requested of plan.categories) {
    const name = byExact.get(requested) ?? byLoose.get(normalizeName(requested))
    if (name === undefined) {
      if (!unmatchedCategories.includes(requested)) unmatchedCategories.push(requested)
    } else if (!categories.includes(name)) {
      categories.push(name)
    }
  }

  if (plan.ranges.length === 0) return { kind: 'none', reason: 'not_needed', unmatchedCategories }

  const { oldest, current } = readableWindow(context.today)
  const lo = monthIndex(oldest)
  const hi = monthIndex(current)
  let budget: number = CHAT_TURN_LIMITS.queryMonthsMax
  let adjusted = false
  const ranges: ChatQueryRange[] = []
  const seen = new Set<string>()

  for (const r of plan.ranges) {
    let s = monthIndex(r.start)
    let e = monthIndex(r.end)
    if (s > e) [s, e] = [e, s]
    const cs = Math.max(s, lo)
    const ce = Math.min(e, hi)
    if (cs !== s || ce !== e) adjusted = true
    if (cs > ce) continue
    const key = `${cs}:${ce}`
    if (seen.has(key)) continue
    seen.add(key)
    if (budget === 0) {
      adjusted = true
      continue
    }
    const start = Math.max(cs, ce - budget + 1)
    if (start !== cs) adjusted = true
    ranges.push({ start: monthFromIndex(start), end: monthFromIndex(ce) })
    budget -= ce - start + 1
  }

  if (ranges.length === 0) return { kind: 'none', reason: 'out_of_window', unmatchedCategories }

  const months = new Set<number>()
  for (const r of ranges) {
    for (let i = monthIndex(r.start); i <= monthIndex(r.end); i++) months.add(i)
  }
  return {
    kind: 'ledger',
    ranges,
    months: [...months].sort((a, b) => a - b).map(monthFromIndex),
    categories,
    unmatchedCategories,
    adjusted,
  }
}

// ── RPC readout (parse at the boundary) ──────────────────────────────────────

export interface LedgerReadRow {
  month: string
  category: string
  type: FundType
  amount: number
  /** Resolved monthly budget (expense) / goal (saving); null when none applies. */
  target: number | null
}

export interface LedgerReadout {
  rows: LedgerReadRow[]
  incompleteMonths: string[]
}

const YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isAmount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

/** `chat_ledger_months` jsonb → typed readout; null on any shape drift. */
export function parseLedgerReadout(raw: unknown): LedgerReadout | null {
  if (!isRecord(raw) || !Array.isArray(raw.rows) || !Array.isArray(raw.incompleteMonths)) {
    return null
  }
  const rows: LedgerReadRow[] = []
  for (const r of raw.rows) {
    if (
      !isRecord(r) ||
      typeof r.month !== 'string' ||
      !YM_RE.test(r.month) ||
      typeof r.category !== 'string' ||
      !(FUND_TYPES as readonly unknown[]).includes(r.type) ||
      !isAmount(r.amount) ||
      !(r.target === null || r.target === undefined || isAmount(r.target))
    ) {
      return null
    }
    rows.push({
      month: r.month,
      category: r.category,
      type: r.type as FundType,
      amount: r.amount,
      target: isAmount(r.target) ? r.target : null,
    })
  }
  const incompleteMonths: string[] = []
  for (const m of raw.incompleteMonths) {
    if (typeof m !== 'string' || !YM_RE.test(m)) return null
    incompleteMonths.push(m)
  }
  return { rows, incompleteMonths }
}

// ── Presentation for the answer prompt ───────────────────────────────────────

const TYPE_LABEL: Record<FundType, string> = {
  income: '수입',
  expense: '지출',
  saving: '저축',
  investment: '투자',
}

const TOP_EXPENSES_MAX = 5

interface Totals {
  income: number
  expense: number
  saving: number
  investment: number
}

function totalsOf(rows: readonly LedgerReadRow[]): Totals {
  const t: Totals = { income: 0, expense: 0, saving: 0, investment: 0 }
  for (const r of rows) t[r.type] += r.amount
  return t
}

function presentTotals(t: Totals) {
  return {
    수입: formatWonKrw(t.income),
    지출: formatWonKrw(t.expense),
    저축: formatWonKrw(t.saving),
    투자: formatWonKrw(t.investment),
    수지: formatWonKrw(t.income - t.expense - t.saving - t.investment),
  }
}

function monthsOf(range: ChatQueryRange): string[] {
  const out: string[] = []
  for (let i = monthIndex(range.start); i <= monthIndex(range.end); i++) out.push(monthFromIndex(i))
  return out
}

/** Sum rows of one category name per month (inactive same-name categories merge). */
function categoryMonth(rows: readonly LedgerReadRow[], name: string, month: string) {
  let amount = 0
  let target: number | null = null
  let type: FundType | null = null
  for (const r of rows) {
    if (r.category !== name || r.month !== month) continue
    amount += r.amount
    type = r.type
    if (r.target !== null) target = r.target
  }
  return { amount, target, type }
}

function presentTargetCell(amount: number, target: number | null) {
  return target === null
    ? {}
    : { 목표: formatWonKrw(target), 남은금액: formatWonKrw(target - amount) }
}

/**
 * Korean, display-formatted view of the read. Every number here is computed
 * from the RPC rows in integer KRW; the model only quotes them.
 */
export function presentChatLedger(
  query: Extract<ResolvedChatQuery, { kind: 'ledger' }>,
  readout: LedgerReadout,
  today: string,
  knownTypes: ReadonlyMap<string, FundType>,
): unknown {
  const currentMonth = today.slice(0, 7)

  const periods = query.ranges.map((range) => {
    const months = monthsOf(range)
    const inRange = readout.rows.filter((r) => months.includes(r.month))
    const expenseTotal = totalsOf(inRange).expense

    const expenseByCategory = new Map<string, number>()
    for (const r of inRange) {
      if (r.type === 'expense' && r.amount > 0) {
        expenseByCategory.set(r.category, (expenseByCategory.get(r.category) ?? 0) + r.amount)
      }
    }
    const topExpenses = [...expenseByCategory]
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP_EXPENSES_MAX)
      .map(([name, amount]) => ({
        카테고리: name,
        금액: formatWonKrw(amount),
        비중: expenseTotal > 0 ? `${Math.round((amount / expenseTotal) * 100)}%` : '0%',
      }))

    const requested = query.categories.map((name) => {
      const cells = months.map((month) => ({ month, ...categoryMonth(inRange, name, month) }))
      const type = cells.find((c) => c.type !== null)?.type ?? knownTypes.get(name) ?? null
      return {
        카테고리: name,
        유형: type === null ? null : TYPE_LABEL[type],
        합계: formatWonKrw(cells.reduce((sum, c) => sum + c.amount, 0)),
        월별: cells.map((c) => ({
          월: c.month,
          금액: formatWonKrw(c.amount),
          ...presentTargetCell(c.amount, c.target),
        })),
      }
    })

    return {
      기간: range.start === range.end ? range.start : `${range.start} ~ ${range.end}`,
      합계: presentTotals(totalsOf(inRange)),
      월별: months.map((month) => ({
        월: month,
        ...(month === currentMonth ? { 진행중: true } : {}),
        ...(readout.incompleteMonths.includes(month) ? { 고정항목미반영: true } : {}),
        ...presentTotals(totalsOf(inRange.filter((r) => r.month === month))),
      })),
      상위지출카테고리: topExpenses,
      ...(requested.length > 0 ? { 요청카테고리: requested } : {}),
    }
  })

  // "예산 얼마 남았어?" without a named category: the current month's budgets
  // and goals, as the dashboard shows them.
  const budgetRows =
    query.categories.length === 0 && query.months.includes(currentMonth)
      ? readout.rows
          .filter((r) => r.month === currentMonth && r.target !== null && r.target > 0)
          .map((r) => ({
            카테고리: r.category,
            유형: TYPE_LABEL[r.type],
            실적: formatWonKrw(r.amount),
            ...presentTargetCell(r.amount, r.target),
          }))
      : []

  return {
    조회여부: true,
    기준일: today,
    범위조정: query.adjusted,
    조회기간: periods,
    ...(budgetRows.length > 0 ? { 현재월예산현황: budgetRows } : {}),
    ...(readout.incompleteMonths.length > 0 ? { 고정항목미반영월: readout.incompleteMonths } : {}),
    ...(query.unmatchedCategories.length > 0 ? { 미확인카테고리: query.unmatchedCategories } : {}),
  }
}

function presentNoRead(
  query: Extract<ResolvedChatQuery, { kind: 'none' }>,
  today: string,
): unknown {
  const { oldest, current } = readableWindow(today)
  return {
    조회여부: false,
    사유: query.reason === 'out_of_window' ? '조회가능범위밖' : '장부수치불필요',
    기준일: today,
    조회가능범위: `${oldest} ~ ${current}`,
    ...(query.unmatchedCategories.length > 0 ? { 미확인카테고리: query.unmatchedCategories } : {}),
  }
}

// ── Orchestration ────────────────────────────────────────────────────────────

export interface ChatTurnDeps {
  /** One structured provider call (model, effort, safety id already bound). */
  callModel: (args: {
    prompt: FeaturePrompt
    validate: (content: unknown) => ResultValidation
    maxOutputTokens: number
    deadlineMs: number
  }) => Promise<OpenAIResult>
  /** Ledger categories (active and inactive), read with the caller's JWT. */
  listCategories: () => Promise<ChatCategoryRef[]>
  /** `chat_ledger_months` RPC with the caller's JWT; returns the raw jsonb. */
  readMonths: (months: string[], today: string) => Promise<unknown>
  nowMs: () => number
}

const ZERO_USAGE: OpenAIUsage = { promptTokens: 0, completionTokens: 0 }

function addUsage(a: OpenAIUsage, b: OpenAIUsage | undefined): OpenAIUsage {
  return {
    promptTokens: a.promptTokens + (b?.promptTokens ?? 0),
    completionTokens: a.completionTokens + (b?.completionTokens ?? 0),
  }
}

function errorMessage(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 300)
}

/**
 * Run one chat turn. Throws `OpenAIError` on every failure, carrying the usage
 * the provider already billed (the plan call is billed even when the read or
 * the answer fails afterwards), so the gateway settles instead of refunding.
 */
export async function runChatTurn(
  args: { input: ChatTurnInput; reasoningEffort: OpenAIReasoningEffort },
  deps: ChatTurnDeps,
): Promise<OpenAIResult> {
  const { input, reasoningEffort } = args
  const started = deps.nowMs()
  const deadlineAt = started + chatTurnDeadlineMsFor(reasoningEffort)
  const today = kstToday(started)
  const { oldest, current } = readableWindow(today)

  let categories: ChatCategoryRef[]
  try {
    categories = await deps.listCategories()
  } catch (e) {
    // Nothing billed yet → the gateway refunds the reservation.
    throw new OpenAIError('upstream', `chat category read failed: ${errorMessage(e)}`, {
      reason: 'ledger_read',
    })
  }
  const plannerCategories = dedupeByName(categories).slice(0, CHAT_TURN_LIMITS.plannerCategoriesMax)

  // ── phase 1: plan ──
  const planCall = await deps.callModel({
    prompt: chatPlanPrompt({
      today,
      currentMonth: current,
      oldestMonth: oldest,
      categories: plannerCategories,
      messages: input.messages,
      rangesMax: CHAT_TURN_LIMITS.queryRangesMax,
      categoriesMax: CHAT_TURN_LIMITS.queryCategoriesMax,
    }),
    validate: (content) => {
      const plan = parseChatPlan(content)
      return plan.ok ? { ok: true } : plan
    },
    maxOutputTokens: chatPlanMaxOutputTokensFor(reasoningEffort),
    // At most half the turn, so the answer always has a full call's budget left.
    deadlineMs: Math.floor((deadlineAt - deps.nowMs()) / 2),
  })
  let usage = addUsage(ZERO_USAGE, planCall)
  const plan = parseChatPlan(planCall.content)
  if (!plan.ok) {
    // callModel only resolves validated content; reaching here is a bug.
    throw new OpenAIError('parse', `plan accepted but unparsable: ${plan.message}`, {
      reason: 'parse',
      usage,
    })
  }

  // ── execute ──
  const query = resolveChatQuery(plan.value, { today, categories })
  let ledger: unknown
  let scope: ChatQueryScope
  if (query.kind === 'ledger') {
    let readout: LedgerReadout | null
    try {
      readout = parseLedgerReadout(await deps.readMonths(query.months, today))
    } catch (e) {
      throw new OpenAIError('upstream', `chat ledger read failed: ${errorMessage(e)}`, {
        reason: 'ledger_read',
        usage,
      })
    }
    if (readout === null) {
      throw new OpenAIError('upstream', 'chat ledger read returned an unexpected shape', {
        reason: 'ledger_read',
        usage,
      })
    }
    const knownTypes = new Map(categories.map((c) => [c.name, c.type]))
    ledger = presentChatLedger(query, readout, today, knownTypes)
    scope = {
      kind: 'ledger',
      asOf: today,
      ranges: query.ranges,
      categories: query.categories,
      adjusted: query.adjusted,
      incompleteMonths: readout.incompleteMonths,
    }
  } else {
    ledger = presentNoRead(query, today)
    scope = { kind: 'none', reason: query.reason }
  }

  // ── phase 2: answer ──
  const remainingMs = deadlineAt - deps.nowMs()
  if (remainingMs <= 0) {
    throw new OpenAIError('upstream', 'chat turn deadline spent before the answer call', {
      reason: 'timeout',
      usage,
    })
  }
  let answerCall: OpenAIResult
  try {
    answerCall = await deps.callModel({
      prompt: chatAnswerPrompt({ messages: input.messages, ledger }),
      validate: validateChatReply,
      maxOutputTokens: maxOutputTokensFor('chat_turn', reasoningEffort),
      deadlineMs: remainingMs,
    })
  } catch (e) {
    if (e instanceof OpenAIError) {
      throw new OpenAIError(e.kind, e.message, {
        status: e.status,
        reason: e.reason,
        usage: addUsage(usage, e.usage),
      })
    }
    throw new OpenAIError('upstream', errorMessage(e), { reason: 'network', usage })
  }
  usage = addUsage(usage, answerCall)

  const reply = (answerCall.content as { reply: string }).reply
  const result: ChatTurnResult = { reply, scope }
  return {
    content: result,
    model: answerCall.model,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
  }
}

/** Planner sees each name once; an inactive duplicate of an active name adds nothing. */
function dedupeByName(categories: readonly ChatCategoryRef[]): ChatCategoryRef[] {
  const seen = new Set<string>()
  return categories.filter((c) => (seen.has(c.name) ? false : (seen.add(c.name), true)))
}
