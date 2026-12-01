# `ai-gateway`

Provider-paid in-app AI entrypoint. Spec: `docs/4` §4.6.1 / §7.1, tracker S02.

## Control flow

```text
parse body (≤32 KiB) → getUser → AI_FEATURES_ENABLED → AI_CHAT_ENABLED (chat_turn only)
  → in_app_ai_enabled + disclosure_version == AI_DISCLOSURE_VERSION
  → is_ledger_member(minRole) → feature input limits
  → cache hit? (same model + reasoning effort + schema-valid; no quota) → claim_ai_quota
  → OpenAI Responses API (effort-derived deadline, strict JSON Schema + domain validate)
     chat_turn: plan call → chat_ledger_months RPC (caller's JWT) → answer call (chat.ts)
  → settle | refund
  (settle/refund use claim's KST `day` so midnight-crossing calls release the same reservation)
  → optional cache upsert → audit log
```

Effective opt-in requires both the boolean and `disclosure_version` matching
`AI_DISCLOSURE_VERSION` in `config.ts` (mirrored in `src/ai/types.ts`). Bump the
constant when the named foreign processor or disclosure changes; users must
re-enable under the new copy before data is sent.

## Secrets

| Name                        | Required | Notes                                                                  |
| --------------------------- | -------- | ---------------------------------------------------------------------- |
| `OPENAI_API_KEY`            | yes      | OpenAI server-side API key                                             |
| `OPENAI_MODEL`              | yes      | Model ID forwarded to OpenAI without a local format or allowlist check |
| `OPENAI_REASONING_EFFORT`   | yes      | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`          |
| `AI_FEATURES_ENABLED`       | yes\*    | only `true` enables paid calls                                         |
| `AI_CHAT_ENABLED`           | no       | `chat_turn` rollout flag; only `true` opens chat (see below)           |
| `SUPABASE_URL`              | auto     | platform                                                               |
| `SUPABASE_ANON_KEY`         | auto     | user JWT / getUser                                                     |
| `SUPABASE_SERVICE_ROLE_KEY` | auto     | quota + cache writes                                                   |

\*Dark launch: keep `false` until privacy gate (S04) + allowlist.

`OPENAI_MODEL` and `OPENAI_REASONING_EFFORT` have **no fallback**. A missing or
empty model setting, or an invalid effort, fails every request with `upstream`
(502) and an `ai_gateway_config_error` log line. This check runs _before_
`AI_FEATURES_ENABLED`. The gateway does not check model ID format or maintain a
model allowlist; OpenAI determines whether the configured project can use it.
Set all secrets before first deploy.

Not every reasoning model supports every effort value; a rejected value comes back
as `upstream` + HTTP 400 from the provider, not as a config error.

### Reasoning effort drives the token budget _and the deadline_

`max_output_tokens` on the Responses API covers **reasoning + visible output**.
Raising the effort therefore raises what a request may generate, and the gateway
sizes all three knobs together in `config.ts`:

- `VISIBLE_OUTPUT_TOKENS[feature]` — what the JSON result itself needs
- `REASONING_HEADROOM_TOKENS[effort]` — ceiling added on top (`none` → 0, `xhigh` → 25k)
- `maxOutputTokensFor(feature, effort)` — the only supported way to build the wire value
- `tokenEstimateFor(feature, effort)` — the quota reservation, since reasoning tokens are billed as output
- `requestDeadlineMsFor(effort)` — the wall-clock budget, which has to scale with them

Headroom is a ceiling, not an allocation: unused tokens are never generated or
billed. Never send `VISIBLE_OUTPUT_TOKENS` directly — the budget runs out during
reasoning and the response comes back `incomplete` with nothing usable, after the
provider has already billed input + reasoning.

A **flat** deadline is the same class of bug in the other direction: at `high`
the wire budget is ~16.5k tokens, which no model emits inside 20s, so any request
that actually used its reasoning allowance aborted as `upstream`/`timeout` after
the provider had begun billing. `REQUEST_DEADLINE_MS` scales with effort for that
reason, and `config.test.ts` fails if headroom is raised without moving it.

The deadline covers the **whole** `callOpenAIStructured` call including the parse
retry, not each attempt. A per-attempt timer let one request run two full calls
back to back — double wall clock and double bill, invisible in the audit line.
Out of budget after attempt 1 means reporting that rejection, not starting a
second call the gateway cannot wait for.

Platform ceiling: Supabase returns 504 when a function has not responded within
150s (CPU time is capped at 2s but excludes time awaiting `fetch`), so the table
must leave room for the auth/quota/cache round trips around the call.

## `chat_turn` — separate rollout flag, default off

In-app Q&A chat (`chat_turn`, tracker S12 / docs/4 §5.4) is gated by its own
secret **on top of** the global switch. It is the only multi-turn, per-message
billed feature and the spec keeps it dark longer than P0 (docs/4 §13 step 6,
Key Decision 15), so `AI_FEATURES_ENABLED=true` never enables it by itself:

| `AI_FEATURES_ENABLED` | `AI_CHAT_ENABLED` | `chat_turn`               | other features |
| --------------------- | ----------------- | ------------------------- | -------------- |
| `false` / unset       | any               | `flag_off`                | `flag_off`     |
| `true`                | unset / not true  | `flag_off` (chat message) | on             |
| `true`                | `true`            | on                        | on             |

The check runs before opt-out, membership and quota, so a refused chat call costs
nothing and reveals nothing. The client treats the answer like the kill switch:
the sheet locks and the 앱 AI launcher disappears for the rest of the session.

**Rollout to additional users:** leave `AI_CHAT_ENABLED` unset until both hold:

1. `AI_FEATURES_ENABLED=true` has been on for at least one week of real use with
   the P0 features and the observed provider spend is on a ≤ ~$50/month
   trajectory (tracker R3), and
2. the provider-side spend limit is set.

**Single-owner deployment:** the owner can record R3 as skipped and enable chat
immediately. Applying `AI_CHAT_ENABLED=true` completes R6. The 10/day and 60/month
chat quotas have been non-binding since migration 0018.

Enable chat with `supabase secrets set AI_CHAT_ENABLED=true` (tracker R6).
Roll back with `supabase secrets set AI_CHAT_ENABLED=false`.
Hard limits per turn (Edge `validation`, no quota claimed): ≤12 messages,
≤500 chars each, last message `user`, no other input keys (the retired client
snapshot `context` is rejected). The reply is rejected as `parse` above 1,200
chars. Chat is never cached.

### Server-side ledger read (`chat.ts`, migration 0021)

The client sends the conversation only. Each turn is two provider calls around
one database read, all inside one claim:

1. **Plan** (`chat_query_plan` schema): up to 3 `YYYY-MM` ranges + up to 5
   category names for the last question, resolved against the KST date. Empty
   ranges = no ledger figures needed.
2. **Read**: `resolveChatQuery` clamps the plan to the readable window (current
   month back 60 months, ≤24 distinct months per turn, category names matched to
   the ledger's own), then `chat_ledger_months(p_ledger, p_months, p_today)` runs
   with the **caller's JWT** (SECURITY INVOKER + explicit `is_ledger_member`
   check). It is read-only — it never materializes recurring items (migration
   0022), so it sums only existing rows by month × category in SQL, resolves
   monthly targets like the dashboard, and reports months whose recurring items
   have not been materialized yet (for any role). It returns one jsonb
   document because a row-set RPC would be clipped at PostgREST `max_rows`.
3. **Answer** (`chat_turn_result` schema, `{ reply }` only) from the read,
   presented with ₩ strings computed in `chat.ts`.

The response is `{ reply, scope }`. `scope` is built from the **executed**
query, never from model output, and the client shows it under each answer
(`kind: 'ledger'` with ranges/categories/asOf/adjusted/incompleteMonths, or
`kind: 'none'` with `not_needed` / `out_of_window`).

Budget: `tokenEstimateFor('chat_turn')` reserves reasoning once per call (×2);
the whole turn shares `chatTurnDeadlineMsFor(effort)` (2× the per-call deadline,
capped at 140s under the 150s platform limit), and the plan call gets at most
half of it. A failure after the plan call settles the usage already billed
instead of refunding it; a read failure is logged as `upstream_reason: ledger_read`.

**Deploy order:** `supabase db push` (0021) → `supabase functions deploy
ai-gateway` → SPA build. Old and new clients are not wire-compatible (the old
SPA sends `context`, which the new Edge rejects; the new SPA requires `scope`),
so ship the function and the SPA back to back.

## Deploy (not Amplify)

```bash
supabase secrets set OPENAI_API_KEY=... AI_FEATURES_ENABLED=false
supabase secrets set AI_CHAT_ENABLED=false   # chat stays dark until the policy above is met
supabase secrets set OPENAI_MODEL=gpt-5.6-luna
supabase secrets set OPENAI_REASONING_EFFORT=<none|minimal|low|medium|high|xhigh|max>
supabase functions deploy ai-gateway
```

List models the configured key can access:

```bash
curl -sS https://api.openai.com/v1/models -H "Authorization: Bearer $OPENAI_API_KEY"
```

## Debugging `code: "upstream"` (HTTP 502)

Boot success + audit `ok:false, code:"upstream"` means the handler reached OpenAI (or failed before the call with a missing key) and mapped the failure to 502. The **client** always gets the generic Korean message; the **audit log** carries the real cause:

| Audit field       | Meaning                                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `upstream_reason` | `http` / `timeout` / `missing_key` / `network` / `parse` / `empty` / `incomplete` / `refusal` / `ledger_read` (chat only: category list or `chat_ledger_months` failed) |
| `upstream_status` | Provider HTTP status (when `reason=http`)                                                                                                                               |
| `error_detail`    | Short redacted message (e.g. `OpenAI HTTP 401: …`)                                                                                                                      |

Common mappings:

- `missing_key` → set secret: `supabase secrets set OPENAI_API_KEY=...`
- `http` + 401/403 → invalid/rotated key
- `http` + 404 → configured model id is unavailable for the OpenAI project
- `http` + 400 → the configured effort is not supported by the configured model
- `http` + 429 → OpenAI quota/rate limit
- `timeout` → the call exceeded `requestDeadlineMsFor(effort)`. If `latency_ms` sits right at
  that deadline, the effort is too high for the work (a 2-bullet summary does not need `xhigh`) —
  lower `OPENAI_REASONING_EFFORT` before raising the table. A timeout well _under_ the deadline
  points at egress or a cold start instead.
- `incomplete` + `max_output_tokens` → budget consumed before a usable result. `error_detail`
  carries both knobs (`max_output_tokens=… , effort=…`); raise `REASONING_HEADROOM_TOKENS`
  for that effort or lower `OPENAI_REASONING_EFFORT`. **This failure is billed** — the
  provider charged input + reasoning — so it is refunded to the user's quota but not to us.
- `refusal` → model declined; the request is not retried
- `parse` → JSON that passed `strict: true` but failed the feature validator, twice (or once,
  when the deadline had no room for a retry). `strict` already enforces types, enum, item counts,
  and string lengths, so the surviving checks are the prose rules JSON Schema cannot express —
  for `month_insight`, `hasExcessiveMoneyRepetition` and `hasInvalidMonthInsightAdvice`.
  `error_detail` carries the exact validator message; fix the **prompt** to state that constraint
  numerically, and bump `MONTH_INSIGHT_PROMPT_REV` so the cache does not serve stale bullets.

A config-time failure (missing or empty `OPENAI_MODEL` / invalid `OPENAI_REASONING_EFFORT` / missing Supabase env)
logs `audit: "ai_gateway_config_error"` instead and never reaches the audit line above.

Redeploy after this logging lands, reproduce one request, then read Edge Functions → ai-gateway → Logs for the audit line.

## Tests

Mock-deps acceptance (no Docker, no Deno):

```bash
pnpm exec vp test run supabase/functions/ai-gateway/
```

`gateway.test.ts` covers control flow via injected `GatewayDeps`; `config.test.ts`
covers env parsing and the token-budget arithmetic; `openai.test.ts` covers the
Responses API wire shape with a stubbed `fetch`.
