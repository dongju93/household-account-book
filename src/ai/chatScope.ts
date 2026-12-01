/**
 * Client-side re-check of the `chat_turn` result before it is rendered (AGENTS.md
 * invariant: grounding is checked client-side). Pure: no I/O.
 *
 * `parseChatTurnResult` is the only place the wire shape is trusted. It rebuilds
 * the result from known fields only, so an unexpected key from the gateway never
 * flows into state or the DOM.
 */

import type { ChatQueryRange, ChatQueryScope, ChatTurnResult } from './types'

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMonth(value: unknown): value is string {
  return typeof value === 'string' && MONTH_RE.test(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
}

function parseRange(raw: unknown): ChatQueryRange | null {
  if (!isRecord(raw)) return null
  const { start, end } = raw
  if (!isMonth(start) || !isMonth(end) || start > end) return null
  return { start, end }
}

function parseScope(raw: unknown): ChatQueryScope | null {
  if (!isRecord(raw)) return null

  switch (raw.kind) {
    case 'none': {
      const { reason } = raw
      if (reason !== 'not_needed' && reason !== 'out_of_window') return null
      return { kind: 'none', reason }
    }
    case 'ledger': {
      const { asOf, ranges, categories, adjusted, incompleteMonths } = raw
      if (typeof asOf !== 'string' || !DATE_RE.test(asOf)) return null
      if (!Array.isArray(ranges) || ranges.length === 0) return null
      const parsedRanges: ChatQueryRange[] = []
      for (const r of ranges) {
        const range = parseRange(r)
        if (!range) return null
        parsedRanges.push(range)
      }
      if (!isStringArray(categories)) return null
      if (typeof adjusted !== 'boolean') return null
      if (!Array.isArray(incompleteMonths) || !incompleteMonths.every(isMonth)) return null
      return {
        kind: 'ledger',
        asOf,
        ranges: parsedRanges,
        categories: [...categories],
        adjusted,
        incompleteMonths: [...incompleteMonths],
      }
    }
    default:
      return null
  }
}

/**
 * Returns a freshly built `ChatTurnResult` with the reply trimmed, or `null` when
 * any rule fails. A `null` means the gateway answered in a shape this client does
 * not understand, so the caller must not render it.
 */
export function parseChatTurnResult(raw: unknown): ChatTurnResult | null {
  if (!isRecord(raw)) return null
  const reply = typeof raw.reply === 'string' ? raw.reply.trim() : ''
  if (reply.length === 0) return null
  const scope = parseScope(raw.scope)
  if (!scope) return null
  return { reply, scope }
}

function formatRange(range: ChatQueryRange): string {
  return range.start === range.end ? range.start : `${range.start}~${range.end}`
}

/** Korean provenance caption shown under an answer: what the Edge actually read. */
export function describeChatScope(scope: ChatQueryScope): string {
  if (scope.kind === 'none') {
    return scope.reason === 'not_needed'
      ? '장부 조회 없음'
      : '요청 기간이 조회 가능 범위 밖이라 장부를 조회하지 않았습니다'
  }

  const parts = [`조회 범위 ${scope.ranges.map(formatRange).join(', ')}`]
  if (scope.categories.length > 0) parts.push(scope.categories.join(', '))
  parts.push(`${scope.asOf} 기준`)
  if (scope.adjusted) parts.push('요청 범위 일부 조정')
  if (scope.incompleteMonths.length > 0) {
    parts.push(`고정 항목 미반영 ${scope.incompleteMonths.join(', ')}`)
  }
  return parts.join(' · ')
}
