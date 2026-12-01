import { describe, expect, it } from 'vite-plus/test'

import { describeChatScope, parseChatTurnResult } from './chatScope'
import type { ChatQueryScope } from './types'

const LEDGER: ChatQueryScope = {
  kind: 'ledger',
  asOf: '2026-12-01',
  ranges: [{ start: '2025-01', end: '2025-12' }],
  categories: ['식비'],
  adjusted: false,
  incompleteMonths: [],
}

function ledger(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...LEDGER, ...over }
}

function result(scope: unknown, reply: unknown = '답변입니다.'): unknown {
  return { reply, scope }
}

describe('parseChatTurnResult', () => {
  it('accepts a none/not_needed scope', () => {
    expect(parseChatTurnResult(result({ kind: 'none', reason: 'not_needed' }))).toEqual({
      reply: '답변입니다.',
      scope: { kind: 'none', reason: 'not_needed' },
    })
  })

  it('accepts a none/out_of_window scope', () => {
    expect(parseChatTurnResult(result({ kind: 'none', reason: 'out_of_window' }))).toEqual({
      reply: '답변입니다.',
      scope: { kind: 'none', reason: 'out_of_window' },
    })
  })

  it('accepts a valid ledger scope', () => {
    expect(parseChatTurnResult(result(LEDGER))).toEqual({ reply: '답변입니다.', scope: LEDGER })
  })

  it('accepts a single-month range and a ledger scope with incomplete months', () => {
    const scope = ledger({
      ranges: [{ start: '2026-03', end: '2026-03' }],
      categories: [],
      adjusted: true,
      incompleteMonths: ['2026-11', '2026-12'],
    })
    expect(parseChatTurnResult(result(scope))?.scope).toEqual(scope)
  })

  it('trims the reply and returns the trimmed string', () => {
    expect(parseChatTurnResult(result(LEDGER, '  \n답변\t '))?.reply).toBe('답변')
  })

  it('rejects a non-object input', () => {
    expect(parseChatTurnResult(null)).toBeNull()
    expect(parseChatTurnResult('답변')).toBeNull()
    expect(parseChatTurnResult([{ reply: '답변', scope: LEDGER }])).toBeNull()
  })

  it('rejects a reply that is missing, non-string, or blank after trim', () => {
    expect(parseChatTurnResult({ scope: LEDGER })).toBeNull()
    expect(parseChatTurnResult(result(LEDGER, 42))).toBeNull()
    expect(parseChatTurnResult(result(LEDGER, '   \n'))).toBeNull()
    expect(parseChatTurnResult(result(LEDGER, ''))).toBeNull()
  })

  it('rejects a missing or non-object scope', () => {
    expect(parseChatTurnResult({ reply: '답변' })).toBeNull()
    expect(parseChatTurnResult(result(null))).toBeNull()
    expect(parseChatTurnResult(result('ledger'))).toBeNull()
    expect(parseChatTurnResult(result([LEDGER]))).toBeNull()
  })

  it('rejects an unknown scope kind', () => {
    expect(parseChatTurnResult(result({ kind: 'snapshot', months: [] }))).toBeNull()
  })

  it('rejects a none scope with an unknown reason', () => {
    expect(parseChatTurnResult(result({ kind: 'none', reason: 'unknown' }))).toBeNull()
    expect(parseChatTurnResult(result({ kind: 'none' }))).toBeNull()
  })

  it('rejects a ledger scope with a malformed asOf', () => {
    expect(parseChatTurnResult(result(ledger({ asOf: '2026-12' })))).toBeNull()
    expect(parseChatTurnResult(result(ledger({ asOf: 20261201 })))).toBeNull()
    expect(parseChatTurnResult(result(ledger({ asOf: undefined })))).toBeNull()
  })

  it('rejects a ledger scope with no ranges or a non-array ranges', () => {
    expect(parseChatTurnResult(result(ledger({ ranges: [] })))).toBeNull()
    expect(parseChatTurnResult(result(ledger({ ranges: '2025-01' })))).toBeNull()
  })

  it('rejects a range whose month is malformed or out of bounds', () => {
    const bad = [
      { start: '2025-13', end: '2025-13' },
      { start: '2025-00', end: '2025-01' },
      { start: '2025-1', end: '2025-12' },
      { start: '2025-01', end: '2025-12-01' },
      { start: 202501, end: 202512 },
    ]
    for (const range of bad) {
      expect(parseChatTurnResult(result(ledger({ ranges: [range] })))).toBeNull()
    }
  })

  it('rejects a range whose start is after its end', () => {
    expect(
      parseChatTurnResult(result(ledger({ ranges: [{ start: '2026-02', end: '2026-01' }] }))),
    ).toBeNull()
  })

  it('rejects the whole result when any one range is invalid', () => {
    const ranges = [
      { start: '2025-01', end: '2025-02' },
      { start: '2025-05', end: '2025-04' },
    ]
    expect(parseChatTurnResult(result(ledger({ ranges })))).toBeNull()
  })

  it('rejects categories that are not an array of strings', () => {
    expect(parseChatTurnResult(result(ledger({ categories: '식비' })))).toBeNull()
    expect(parseChatTurnResult(result(ledger({ categories: ['식비', 3] })))).toBeNull()
    expect(parseChatTurnResult(result(ledger({ categories: undefined })))).toBeNull()
  })

  it('rejects adjusted that is not a boolean', () => {
    expect(parseChatTurnResult(result(ledger({ adjusted: 'false' })))).toBeNull()
    expect(parseChatTurnResult(result(ledger({ adjusted: undefined })))).toBeNull()
  })

  it('rejects incompleteMonths that are not an array of YYYY-MM strings', () => {
    expect(parseChatTurnResult(result(ledger({ incompleteMonths: '2026-11' })))).toBeNull()
    expect(parseChatTurnResult(result(ledger({ incompleteMonths: ['2026-11', ''] })))).toBeNull()
    expect(parseChatTurnResult(result(ledger({ incompleteMonths: ['2026-14'] })))).toBeNull()
  })

  it('drops unknown keys at every level and returns a new object', () => {
    const raw = {
      reply: '  답변  ',
      extra: 'leaked',
      scope: {
        kind: 'ledger',
        asOf: '2026-12-01',
        ranges: [{ start: '2025-01', end: '2025-12', note: 'x' }],
        categories: ['식비'],
        adjusted: false,
        incompleteMonths: [],
        sql: 'select 1',
      },
    }
    const parsed = parseChatTurnResult(raw)
    expect(parsed).toEqual({
      reply: '답변',
      scope: {
        kind: 'ledger',
        asOf: '2026-12-01',
        ranges: [{ start: '2025-01', end: '2025-12' }],
        categories: ['식비'],
        adjusted: false,
        incompleteMonths: [],
      },
    })
    expect(parsed).not.toBe(raw)
    expect(Object.keys(parsed ?? {})).toEqual(['reply', 'scope'])
    expect(Object.keys(parsed?.scope ?? {}).sort()).toEqual(
      ['adjusted', 'asOf', 'categories', 'incompleteMonths', 'kind', 'ranges'].sort(),
    )
  })

  it('does not share array references with the raw input', () => {
    const categories = ['식비']
    const parsed = parseChatTurnResult(result(ledger({ categories })))
    expect(parsed?.scope.kind).toBe('ledger')
    if (parsed?.scope.kind !== 'ledger') throw new Error('unreachable')
    expect(parsed.scope.categories).not.toBe(categories)
  })
})

describe('describeChatScope', () => {
  it('captions a none/not_needed scope as no ledger read', () => {
    expect(describeChatScope({ kind: 'none', reason: 'not_needed' })).toBe('장부 조회 없음')
  })

  it('captions a none/out_of_window scope as outside the readable window', () => {
    expect(describeChatScope({ kind: 'none', reason: 'out_of_window' })).toBe(
      '요청 기간이 조회 가능 범위 밖이라 장부를 조회하지 않았습니다',
    )
  })

  it('joins the ledger parts with a middle dot in the documented order', () => {
    expect(describeChatScope(LEDGER)).toBe('조회 범위 2025-01~2025-12 · 식비 · 2026-12-01 기준')
  })

  it('shows a single-month range as one month, and multiple ranges comma-separated', () => {
    expect(
      describeChatScope({
        ...LEDGER,
        ranges: [
          { start: '2026-03', end: '2026-03' },
          { start: '2026-06', end: '2026-08' },
        ],
      }),
    ).toBe('조회 범위 2026-03, 2026-06~2026-08 · 식비 · 2026-12-01 기준')
  })

  it('omits the category part when the read covers the whole ledger', () => {
    expect(describeChatScope({ ...LEDGER, categories: [] })).toBe(
      '조회 범위 2025-01~2025-12 · 2026-12-01 기준',
    )
  })

  it('lists several categories comma-separated', () => {
    expect(describeChatScope({ ...LEDGER, categories: ['식비', '교통'] })).toBe(
      '조회 범위 2025-01~2025-12 · 식비, 교통 · 2026-12-01 기준',
    )
  })

  it('appends the adjustment note when the requested range was clamped', () => {
    expect(describeChatScope({ ...LEDGER, adjusted: true })).toBe(
      '조회 범위 2025-01~2025-12 · 식비 · 2026-12-01 기준 · 요청 범위 일부 조정',
    )
  })

  it('appends the unmaterialized months when recurring items are still missing', () => {
    expect(describeChatScope({ ...LEDGER, incompleteMonths: ['2026-11', '2026-12'] })).toBe(
      '조회 범위 2025-01~2025-12 · 식비 · 2026-12-01 기준 · 고정 항목 미반영 2026-11, 2026-12',
    )
  })

  it('puts every optional part in order when all of them apply', () => {
    expect(
      describeChatScope({
        ...LEDGER,
        categories: [],
        adjusted: true,
        incompleteMonths: ['2026-12'],
      }),
    ).toBe(
      '조회 범위 2025-01~2025-12 · 2026-12-01 기준 · 요청 범위 일부 조정 · 고정 항목 미반영 2026-12',
    )
  })
})
