/**
 * Pure-function tests for the `chat_turn` planner: KST day and readable window,
 * plan clamping, RPC readout parsing, and answer presentation (chat.ts).
 * `runChatTurn` is covered elsewhere.
 *
 * Run: pnpm exec vp test run supabase/functions/ai-gateway/chat.test.ts
 */

import { describe, expect, it } from 'vite-plus/test'

import {
  kstToday,
  parseLedgerReadout,
  presentChatLedger,
  readableWindow,
  resolveChatQuery,
  type ChatCategoryRef,
  type LedgerReadout,
  type ResolvedChatQuery,
} from './chat.ts'
import { CHAT_TURN_LIMITS } from './config.ts'
import type { FundType } from './types.ts'
import type { ChatQueryPlan } from './validate.ts'

const TODAY = '2026-12-01'

const CATEGORY_NAMES: ChatCategoryRef[] = [
  { name: '식비', type: 'expense' },
  { name: '카페 간식', type: 'expense' },
]

const LEDGER_CATEGORIES: ChatCategoryRef[] = [
  { name: '식비', type: 'expense' },
  { name: '교통', type: 'expense' },
  { name: '급여', type: 'income' },
  { name: '적금', type: 'saving' },
]

const KNOWN_TYPES = new Map<string, FundType>([['식비', 'expense']])

/** Shape of the presented answer payload; `presentChatLedger` returns `unknown`. */
interface PresentedPeriod {
  기간: string
  합계: Record<string, string>
  월별: Array<Record<string, unknown>>
  상위지출카테고리: Array<Record<string, string>>
  요청카테고리?: Array<{
    카테고리: string
    유형: string | null
    합계: string
    월별: Array<Record<string, unknown>>
  }>
}

interface PresentedLedger {
  조회여부: boolean
  기준일: string
  범위조정: boolean
  조회기간: PresentedPeriod[]
  현재월예산현황?: Array<Record<string, unknown>>
  고정항목미반영월?: string[]
  미확인카테고리?: string[]
}

function makePlan(ranges: Array<[string, string]>, categories: string[] = []): ChatQueryPlan {
  return { ranges: ranges.map(([start, end]) => ({ start, end })), categories }
}

function resolve(plan: ChatQueryPlan, categories: readonly ChatCategoryRef[] = CATEGORY_NAMES) {
  return resolveChatQuery(plan, { today: TODAY, categories })
}

function ledgerOf(plan: ChatQueryPlan, categories: readonly ChatCategoryRef[] = LEDGER_CATEGORIES) {
  const query = resolve(plan, categories)
  if (query.kind !== 'ledger') throw new Error(`expected a ledger query, got ${query.kind}`)
  return query
}

/** Inclusive YYYY-MM list between two months, by index arithmetic. */
function monthsBetween(start: string, end: string): string[] {
  const index = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1
  const out: string[] = []
  for (let i = index(start); i <= index(end); i++) {
    const year = String(Math.floor(i / 12)).padStart(4, '0')
    const month = String((i % 12) + 1).padStart(2, '0')
    out.push(`${year}-${month}`)
  }
  return out
}

function row(
  month: string,
  category: string,
  type: FundType,
  amount: number,
  target: number | null = null,
): LedgerReadout['rows'][number] {
  return { month, category, type, amount, target }
}

// ── kstToday / readableWindow ────────────────────────────────────────────────

describe('kstToday', () => {
  it('UTC 15:00은 KST 자정이므로 다음 날짜가 된다', () => {
    expect(kstToday(Date.parse('2026-11-30T15:00:00Z'))).toBe('2026-12-01')
  })

  it('UTC 14:59:59은 아직 KST 전날이다', () => {
    expect(kstToday(Date.parse('2026-11-30T14:59:59Z'))).toBe('2026-11-30')
  })
})

describe('readableWindow', () => {
  it('60개월 조회 창의 가장 오래된 달은 현재 달 기준 59개월 전이다', () => {
    expect(readableWindow(TODAY)).toEqual({ current: '2026-12', oldest: '2022-01' })
  })

  it('연초에도 창이 같은 길이로 움직인다', () => {
    expect(readableWindow('2027-01-15')).toEqual({ current: '2027-01', oldest: '2022-02' })
  })
})

// ── resolveChatQuery ─────────────────────────────────────────────────────────

describe('resolveChatQuery', () => {
  it('범위가 없으면 장부를 읽지 않는다 (not_needed)', () => {
    expect(resolve(makePlan([]))).toEqual({
      kind: 'none',
      reason: 'not_needed',
      unmatchedCategories: [],
    })
  })

  it('작년 전체 범위는 그대로 12개월 장부 조회가 된다', () => {
    const query = resolve(makePlan([['2025-01', '2025-12']]))
    expect(query).toMatchObject({
      kind: 'ledger',
      ranges: [{ start: '2025-01', end: '2025-12' }],
      categories: [],
      unmatchedCategories: [],
      adjusted: false,
    })
    expect(query.kind === 'ledger' && query.months).toEqual(monthsBetween('2025-01', '2025-12'))
  })

  it('창 밖 범위는 out_of_window로 거른다 (과거)', () => {
    expect(resolve(makePlan([['2010-01', '2010-12']]))).toEqual({
      kind: 'none',
      reason: 'out_of_window',
      unmatchedCategories: [],
    })
  })

  it('창 밖 범위는 out_of_window로 거른다 (미래)', () => {
    expect(resolve(makePlan([['2027-03', '2027-05']]))).toEqual({
      kind: 'none',
      reason: 'out_of_window',
      unmatchedCategories: [],
    })
  })

  it('미래 끝 달은 현재 달로 잘리고 범위조정이 된다', () => {
    expect(resolve(makePlan([['2025-06', '2027-03']]))).toMatchObject({
      kind: 'ledger',
      ranges: [{ start: '2025-06', end: '2026-12' }],
      adjusted: true,
    })
  })

  it('오래된 시작 달은 조회 창의 첫 달로 잘리고 범위조정이 된다', () => {
    expect(resolve(makePlan([['2021-01', '2022-06']]))).toMatchObject({
      kind: 'ledger',
      ranges: [{ start: '2022-01', end: '2022-06' }],
      adjusted: true,
    })
  })

  it('뒤집힌 범위는 조용히 맞바꾸고 범위조정은 하지 않는다', () => {
    expect(resolve(makePlan([['2025-12', '2025-01']]))).toMatchObject({
      kind: 'ledger',
      ranges: [{ start: '2025-01', end: '2025-12' }],
      adjusted: false,
    })
  })

  it('두 범위는 순서대로 모두 유지하고 월은 24개가 된다', () => {
    const query = resolve(
      makePlan([
        ['2024-01', '2024-12'],
        ['2025-01', '2025-12'],
      ]),
    )
    expect(query).toMatchObject({
      kind: 'ledger',
      ranges: [
        { start: '2024-01', end: '2024-12' },
        { start: '2025-01', end: '2025-12' },
      ],
      adjusted: false,
    })
    expect(query.kind === 'ledger' && query.months).toEqual(monthsBetween('2024-01', '2025-12'))
  })

  it('월 예산(24개)을 넘는 세 번째 범위는 버리고 범위조정을 한다', () => {
    const query = resolve(
      makePlan([
        ['2023-01', '2023-12'],
        ['2024-01', '2024-12'],
        ['2025-01', '2025-12'],
      ]),
    )
    expect(query).toMatchObject({
      kind: 'ledger',
      ranges: [
        { start: '2023-01', end: '2023-12' },
        { start: '2024-01', end: '2024-12' },
      ],
      adjusted: true,
    })
    expect(query.kind === 'ledger' && query.months).toHaveLength(24)
  })

  it('48개월 단일 범위는 최신 24개월만 남기고 범위조정을 한다', () => {
    const query = resolve(makePlan([['2023-01', '2026-12']]))
    expect(query).toMatchObject({
      kind: 'ledger',
      ranges: [{ start: '2025-01', end: '2026-12' }],
      adjusted: true,
    })
    expect(query.kind === 'ledger' && query.months).toEqual(monthsBetween('2025-01', '2026-12'))
  })

  it('같은 범위가 두 번 오면 한 번만 유지한다', () => {
    const query = resolve(
      makePlan([
        ['2025-01', '2025-03'],
        ['2025-01', '2025-03'],
      ]),
    )
    expect(query).toMatchObject({
      kind: 'ledger',
      ranges: [{ start: '2025-01', end: '2025-03' }],
      adjusted: false,
    })
    expect(query.kind === 'ledger' && query.months).toHaveLength(3)
  })

  it('겹치는 범위는 둘 다 유지하고 월은 중복 없이 9개가 된다', () => {
    const query = resolve(
      makePlan([
        ['2025-01', '2025-06'],
        ['2025-04', '2025-09'],
      ]),
    )
    expect(query).toMatchObject({
      kind: 'ledger',
      ranges: [
        { start: '2025-01', end: '2025-06' },
        { start: '2025-04', end: '2025-09' },
      ],
      adjusted: false,
    })
    expect(query.kind === 'ledger' && query.months).toEqual(monthsBetween('2025-01', '2025-09'))
  })

  it('카테고리는 정확 일치 후 공백·대소문자 무시로 맞추고 중복과 미확인 이름을 정리한다', () => {
    const query = resolve(
      makePlan([['2025-01', '2025-01']], ['식비', '카페간식', '교통비', '식비']),
    )
    expect(query).toMatchObject({
      kind: 'ledger',
      categories: ['식비', '카페 간식'],
      unmatchedCategories: ['교통비'],
    })
  })

  it('none 결과에도 미확인 카테고리를 남긴다', () => {
    expect(resolve(makePlan([], ['교통비']))).toEqual({
      kind: 'none',
      reason: 'not_needed',
      unmatchedCategories: ['교통비'],
    })
    expect(resolve(makePlan([['2010-01', '2010-12']], ['교통비']))).toEqual({
      kind: 'none',
      reason: 'out_of_window',
      unmatchedCategories: ['교통비'],
    })
  })

  describe('무작위 계획 속성 테스트', () => {
    /** mulberry32: small seeded PRNG so the generated plans are reproducible. */
    function mulberry32(seed: number): () => number {
      let a = seed >>> 0
      return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }

    function randomYm(rand: () => number): string {
      const year = 2015 + Math.floor(rand() * 16) // 2015..2030
      const month = 1 + Math.floor(rand() * 12)
      return `${year}-${String(month).padStart(2, '0')}`
    }

    function randomPlan(rand: () => number): ChatQueryPlan {
      const count = Math.floor(rand() * 4) // 0..3 ranges; endpoints may be reversed
      return {
        ranges: Array.from({ length: count }, () => ({
          start: randomYm(rand),
          end: randomYm(rand),
        })),
        categories: [],
      }
    }

    function invariantViolations(input: ChatQueryPlan, query: ResolvedChatQuery): string[] {
      const { oldest, current } = readableWindow(TODAY)
      const problems: string[] = []

      if (query.kind === 'none') {
        const expected = input.ranges.length === 0 ? 'not_needed' : 'out_of_window'
        if (query.reason !== expected) {
          problems.push(`none reason ${query.reason}, expected ${expected}`)
        }
        return problems
      }

      if (query.ranges.length === 0) problems.push('ledger query without ranges')
      if (query.months.length > CHAT_TURN_LIMITS.queryMonthsMax) {
        problems.push(`${query.months.length} months exceeds the budget`)
      }
      query.months.forEach((month, i) => {
        if (month < oldest || month > current) problems.push(`month ${month} outside window`)
        if (i > 0 && query.months[i - 1] >= month) problems.push(`months not ascending at ${month}`)
      })
      for (const range of query.ranges) {
        if (range.start > range.end) problems.push(`reversed range ${range.start}..${range.end}`)
        if (range.start < oldest || range.end > current) {
          problems.push(`range ${range.start}..${range.end} outside window`)
        }
        for (const month of monthsBetween(range.start, range.end)) {
          if (!query.months.includes(month)) problems.push(`${month} missing from months`)
        }
      }
      // Nothing is clamped or dropped unless flagged, so an unflagged plan must
      // have been entirely inside the window.
      if (!query.adjusted) {
        for (const range of input.ranges) {
          const [s, e] =
            range.start <= range.end ? [range.start, range.end] : [range.end, range.start]
          if (s < oldest || e > current) problems.push(`unadjusted range ${s}..${e} leaves window`)
        }
      }
      return problems
    }

    it('500개의 무작위 계획에서 조회 범위 불변식이 항상 성립한다', () => {
      const rand = mulberry32(20261201)
      let ledgerCount = 0
      let noneCount = 0
      for (let i = 0; i < 500; i++) {
        const input = randomPlan(rand)
        const query = resolve(input)
        if (query.kind === 'ledger') ledgerCount++
        else noneCount++
        expect(invariantViolations(input, query), JSON.stringify(input)).toEqual([])
      }
      // Guard against a generator that only produces one branch.
      expect(ledgerCount).toBeGreaterThan(0)
      expect(noneCount).toBeGreaterThan(0)
    })
  })
})

// ── parseLedgerReadout ───────────────────────────────────────────────────────

const validRow = {
  month: '2025-01',
  category: '식비',
  type: 'expense',
  amount: 400000,
  target: 500000,
}

function withRow(over: Record<string, unknown>) {
  return { rows: [{ ...validRow, ...over }], incompleteMonths: [] }
}

describe('parseLedgerReadout', () => {
  it('유효한 문서를 파싱하고, target이 null이거나 없으면 null로 둔다', () => {
    const raw = {
      rows: [
        { month: '2025-01', category: '식비', type: 'expense', amount: 400000, target: 500000 },
        { month: '2025-01', category: '급여', type: 'income', amount: 3000000, target: null },
        { month: '2025-01', category: '교통', type: 'expense', amount: 100000 },
      ],
      incompleteMonths: ['2025-02'],
    }
    expect(parseLedgerReadout(raw)).toEqual({
      rows: [
        { month: '2025-01', category: '식비', type: 'expense', amount: 400000, target: 500000 },
        { month: '2025-01', category: '급여', type: 'income', amount: 3000000, target: null },
        { month: '2025-01', category: '교통', type: 'expense', amount: 100000, target: null },
      ],
      incompleteMonths: ['2025-02'],
    })
  })

  it.each([
    { label: '객체가 아니면 (null)', input: null },
    { label: '객체가 아니면 (문자열)', input: 'rows' },
    { label: '배열이면', input: [] },
    { label: 'rows가 없으면', input: { incompleteMonths: [] } },
    { label: 'incompleteMonths가 없으면', input: { rows: [] } },
    { label: '월이 2025-13이면', input: withRow({ month: '2025-13' }) },
    { label: '알 수 없는 유형이면', input: withRow({ type: 'transfer' }) },
    { label: '금액이 음수이면', input: withRow({ amount: -1 }) },
    { label: '금액이 소수이면', input: withRow({ amount: 1.5 }) },
    { label: '금액이 숫자가 아니면', input: withRow({ amount: '100' }) },
    { label: '목표가 음수이면', input: withRow({ target: -5 }) },
    {
      label: 'incompleteMonths 항목이 잘못되면',
      input: { rows: [], incompleteMonths: ['2025-1'] },
    },
  ])('거부: $label', ({ input }) => {
    expect(parseLedgerReadout(input)).toBeNull()
  })
})

// ── presentChatLedger ────────────────────────────────────────────────────────

const MAIN_READOUT: LedgerReadout = {
  rows: [
    row('2025-01', '급여', 'income', 3000000),
    row('2025-01', '식비', 'expense', 400000, 500000),
    row('2025-01', '교통', 'expense', 100000),
    row('2025-01', '적금', 'saving', 300000),
    row('2025-02', '식비', 'expense', 600000, 500000),
  ],
  incompleteMonths: [],
}

describe('presentChatLedger', () => {
  it('기간 합계, 월별 수지, 상위지출 비중, 요청카테고리 목표와 남은금액을 계산한다', () => {
    const query = ledgerOf(makePlan([['2025-01', '2025-02']], ['식비']))
    const out = presentChatLedger(query, MAIN_READOUT, TODAY, KNOWN_TYPES) as PresentedLedger
    const period = out.조회기간[0]

    expect(period.기간).toBe('2025-01 ~ 2025-02')
    expect(period.합계).toEqual({
      수입: '₩3,000,000',
      지출: '₩1,100,000',
      저축: '₩300,000',
      투자: '₩0',
      수지: '₩1,600,000',
    })
    expect(period.월별).toHaveLength(2)
    expect(period.월별[0]).toMatchObject({ 월: '2025-01', 수지: '₩2,200,000' })
    expect(period.월별[1]).toMatchObject({ 월: '2025-02', 수지: '-₩600,000' })

    expect(period.상위지출카테고리[0]).toEqual({
      카테고리: '식비',
      금액: '₩1,000,000',
      비중: '91%',
    })
    expect(period.상위지출카테고리[1]).toEqual({ 카테고리: '교통', 금액: '₩100,000', 비중: '9%' })

    expect(period.요청카테고리).toEqual([
      {
        카테고리: '식비',
        유형: '지출',
        합계: '₩1,000,000',
        월별: [
          { 월: '2025-01', 금액: '₩400,000', 목표: '₩500,000', 남은금액: '₩100,000' },
          { 월: '2025-02', 금액: '₩600,000', 목표: '₩500,000', 남은금액: '-₩100,000' },
        ],
      },
    ])

    expect(out.조회여부).toBe(true)
    expect(out.기준일).toBe(TODAY)
    expect(out.범위조정).toBe(false)
    expect(out).not.toHaveProperty('현재월예산현황')
  })

  it('데이터가 없는 달도 ₩0 합계로 월별에 나타난다', () => {
    const query = ledgerOf(makePlan([['2025-01', '2025-02']]))
    const readout: LedgerReadout = {
      rows: [row('2025-01', '급여', 'income', 1000000)],
      incompleteMonths: [],
    }
    const out = presentChatLedger(query, readout, TODAY, KNOWN_TYPES) as PresentedLedger
    expect(out.조회기간[0].월별[1]).toEqual({
      월: '2025-02',
      수입: '₩0',
      지출: '₩0',
      저축: '₩0',
      투자: '₩0',
      수지: '₩0',
    })
  })

  it('카테고리를 지정하지 않으면 현재월의 예산·목표만 현재월예산현황에 담는다', () => {
    const query = ledgerOf(makePlan([['2026-10', '2026-12']]))
    const readout: LedgerReadout = {
      rows: [
        row('2026-12', '식비', 'expense', 200000, 500000),
        row('2026-12', '급여', 'income', 3000000),
        row('2026-11', '식비', 'expense', 450000, 500000),
      ],
      incompleteMonths: [],
    }
    const out = presentChatLedger(query, readout, TODAY, KNOWN_TYPES) as PresentedLedger

    expect(out.현재월예산현황).toEqual([
      { 카테고리: '식비', 유형: '지출', 실적: '₩200,000', 목표: '₩500,000', 남은금액: '₩300,000' },
    ])
    const months = out.조회기간[0].월별
    expect(months.find((m) => m.월 === '2026-12')).toMatchObject({ 진행중: true })
    expect(months.find((m) => m.월 === '2026-11')).not.toHaveProperty('진행중')
  })

  it('고정항목 미반영 달은 월별 표시와 고정항목미반영월로 알린다', () => {
    const query = ledgerOf(makePlan([['2025-01', '2025-02']]))
    const readout: LedgerReadout = { ...MAIN_READOUT, incompleteMonths: ['2025-01'] }
    const out = presentChatLedger(query, readout, TODAY, KNOWN_TYPES) as PresentedLedger

    expect(out.고정항목미반영월).toEqual(['2025-01'])
    expect(out.조회기간[0].월별[0]).toMatchObject({ 월: '2025-01', 고정항목미반영: true })
    expect(out.조회기간[0].월별[1]).not.toHaveProperty('고정항목미반영')
  })

  it('미반영 달이 없으면 고정항목미반영월 키 자체가 없다', () => {
    const query = ledgerOf(makePlan([['2025-01', '2025-02']]))
    const out = presentChatLedger(query, MAIN_READOUT, TODAY, KNOWN_TYPES) as PresentedLedger
    expect(out).not.toHaveProperty('고정항목미반영월')
  })

  it('확인되지 않은 카테고리 이름은 미확인카테고리로 노출한다', () => {
    const query = ledgerOf(makePlan([['2025-01', '2025-02']], ['식비', '없는카테고리']))
    const out = presentChatLedger(query, MAIN_READOUT, TODAY, KNOWN_TYPES) as PresentedLedger

    expect(out.미확인카테고리).toEqual(['없는카테고리'])
    expect(out.조회기간[0].요청카테고리?.map((c) => c.카테고리)).toEqual(['식비'])
  })
})
