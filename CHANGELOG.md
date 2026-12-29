# Changelog

## Unreleased

### Breaking changes

- **Deployment**: Workers for Platforms (`wfp`) is now the default hosting backend. A deployment that still relies on Cloudflare Pages must set `DEPLOYMENT_DEFAULT_BACKEND=pages`; the `apps.deployment_backend` column default is now `wfp` (runtime migration 060). Existing app rows keep their recorded backend.

- **CLI**: `bb keys generate --scope` now takes `account|app` (was an arbitrary string array). Use `--extra-scope <token>` for additional allowlisted scope tokens (`ai:gateway`, `substrate`). Migration: `bb keys generate foo --scope ai:gateway` → `bb keys generate foo --scope account --extra-scope ai:gateway`.

- **Upgrade order**: self-hosters must run `npm run migrate:runtime` (runtime migration 056) **before** upgrading control-api, because the new image selects `apps.paused_by`.

### Added

- **AI special pricing**: a special-pricing organization can be charged a discount off the model maker's list price, never less than provider cost plus a configurable minimum markup. Models without a complete list price are charged provider cost plus a markup. Rates belong to pricing groups, each with rates per model and defaults for other models; an organization without a group uses the default group, which starts with the existing per-model markups. Discounts stay off until the minimum markup is set. Every chat and Messages call with a known list price also records it (`ai_usage_logs.list_cost_usd`) next to the provider's cost, and native Messages calls now record the provider's reported cost when the adapter can look it up. Before upgrading control-api, apply additive control-plane migration **152** and additive runtime migration **064** in every region.

- **Office tool details**: opt-in REST `activity_version=2` adds server-issued invocation UUID references and authorized lazy GETs for bounded, sanitized Input/Result previews. Default/version 1 payloads and strict stored events remain unchanged. Final approval resolutions are distinct from pending receipts; old calls are not backfilled. Apply additive control migration **150** before the API, then upgrade customer Office and docs. SDK/CLI/MCP options are unchanged. See [the detail contract](services/docs/src/content/docs/api-reference/office-api.md#input-and-result-previews-activity-version-2).

- **Office Ask activity**: optional REST `activity_version=1` provides bounded tool observations and safe result summaries, including history and durable replay. Website history records authoritative turn outcomes and exact final-answer identity; older outcomes remain unknown. Apply additive control-plane migration **146** before upgrading control-api. Existing client requests retain their default payloads. See [the activity contract](services/docs/src/content/docs/api-reference/office-api.md#optional-tool-activity).

- **Office clients**: standalone organization-scoped `OfficeClient`, 22 `butterbase office` commands and the optional cloud `manage_office` MCP tool. Includes idempotent Ask with durable public events, exact-turn observation/replay, source-aware decisions, native Substrate business memory, and browser confirmation for enable/pause/resume/approve. Requires a compatible hosted Office backend and the matching shared contract release; no app end-user credential support is implied.

- **Prepared video storage (optional)**: retained private output objects, bounded transfers and durable cleanup, storage limits, authenticated byte-range playback and zero customer charge on failed delivery. Deploy optional move-table compatibility first, apply runtime migration061 in every region, then deploy policy-aware readers with output admission disabled before enabling the new contract. Existing provider-backed jobs keep their original behavior.

- **AI images**: model-specific generation and reference-edit contracts for GPT Image 2.5 Flare/Sunburst, Grok Imagine Image 2.0/Quality, and FLUX 3 Image/Klein, including local option/limit validation. Discover configured availability with `manage_ai` action `list_models`.
- **MCP videos**: `manage_ai` action `submit_video` forwards explicit `reference_declarations` and `prepare_references` to the existing fictional-character preparation flow. Older MCP clients can use REST.
- **AI model listings**: image/video availability requires an enabled, configured generation adapter. Unimplemented discovered models remain internal to catalog discovery.
- **AI video pricing**: recognize cents-based output/continuation and image-input SKUs, plus H3 image allowances and H3 Max resolution tiers. Provider-reported actual cost remains authoritative; unknown quotes retain estimated-cost behavior.

- **Idle pause**: real app requests record home-region activity with an hourly Redis throttle. The optional idle reaper warns owners, cancels pending notices when real traffic returns, and pauses abandoned free projects with a global circuit breaker. It is disabled unless `BUTTERBASE_IDLE_PAUSE_DAYS` is configured; supports dry-run rollout. Migration 056 remains required before deploying the activity hook.

- **Ops**: `scripts/sync-paused-frontends.ts` -- run once after the dispatch worker deploy so apps paused before it show the paused page (rewrites their existing KV routes with `paused`). Idempotent; `--dry-run` lists the apps without writing.
- **Idle pause**: Upgrading a free organization to a paid plan resumes the projects that were paused for inactivity. Projects you or Butterbase support paused stay paused.

- **Assistant API (generic)**: organization-scoped requests can name the organization with the `X-Organization-Id` header (membership-checked); stored assistant conversations record a server-owned `origin` and organization. Organization-locked managed keys are bound to exactly one organization and cannot administer organizations. Approval rows can carry a recorded immutable operation for replay verification.

- **CORS**: `OFFICE_ALLOWED_ORIGINS` accepts a comma-separated list of Office frontend origins; the legacy single `OFFICE_URL` remains supported. Malformed entries fail startup rather than being silently ignored.

- **AI video (optional)**: explicit fictional-character declarations, durable preparation stages, bounded eligible retry, provider cleanup, source retention, and deletion/move fences. Disabled unless the deployment enables eligible apps and models.

- **Durable Objects (security)**: `ctx.env` on the DO side now scrubs
  `BUTTERBASE_INTERNAL_FN_KEY` (in addition to `DO_INVOKER_URL` /
  `DO_INVOKER_TOKEN`). The platform still injects the key into DO env so
  `ctx.invoke` can mint fn→fn bearer headers — user code should use
  `ctx.invoke(...)` instead of reading the key directly. Old DO code that
  ignored `ctx.env` is unaffected.
- **Ops**: `scripts/backfill-do-invoker-env.ts` — iterate all apps with active
  Durable Objects and call `redeployIfActive` on each so their DO Worker picks
  up the `DO_DISPATCH` binding + `DO_INVOKER_*` env keys. Dry-run default;
  `--fix` to apply; `--app` / `--region` to scope. Run once after the first
  ctx.invokeDO deploy per environment.
- **Ops**: `scripts/rotate-do-invoker-token.sh` — atomic rotation across the
  `do-invoker` CF Worker (`wrangler secret put`) and both Fly apps
  (`butterbase-platform`, `butterbase-runtime`). Verifies at the end by
  probing `/invoke` with the new bearer (expects 400 missing routing headers,
  NOT 401). Set `DRY_RUN=1` to walk through without touching anything.
- **Functions**: `ctx.invokeDO(className, instanceKey, body?, opts?)` for calling a
  same-app Durable Object from a function. Uses a platform-managed bearer (never
  exposed via `ctx.env`); intra-app callers reach the DO without going through
  the public HTTP surface. Loop-depth guard (max 4) shared with `ctx.invoke`.
- **Durable Objects**: user DO code can opt into a per-request `ctx` object with
  `env`, `invoke`, `invokeDO`, `user`, `request`, `state` by calling
  `butterbase.ctx(req, this.env, this.state)` at the top of `fetch`. The
  `butterbase` helper is prepended to every DO bundle automatically. Old DO code
  that doesn't call the helper works unchanged.
- **Durable Objects**: DO code can call sibling DOs via `ctx.invokeDO(...)` and
  sibling functions via `ctx.invoke(...)`. DO→DO uses a WfP dispatch-namespace
  binding directly (no shim, topological auth boundary); DO→function goes through
  the same `do-invoker` shim functions use.
- **New Worker `do-invoker`**: platform-owned CF Worker at `services/do-invoker/`
  that translates HTTPS calls from deno-runtime into WfP dispatch calls to user
  DO Workers. Auth is a single platform bearer (`DO_INVOKER_TOKEN`) held only by
  the control-plane processes that need to sign these calls. Rotate with
  `scripts/rotate-do-invoker-token.sh` (see docs). Not on any public route.
  Local dev entry in `docker-compose.local.yml` runs `wrangler dev --local` for
  the shim; note that wrangler dev cannot simulate WfP dispatch namespaces, so
  end-to-end fn↔DO in local dev requires a scratch CF account deploy.
- **Durable Objects**: DO Workers now receive the same env surface as functions:
  - Platform `BUTTERBASE_*` values (APP_ID, API_URL, APP_NAME, REGION, ANON_KEY,
    plus optional SUBDOMAIN / FRONTEND_URL / STRIPE_ACCOUNT_ID / AI_DEFAULT_MODEL)
    injected at deploy time — no need to set these as env vars by hand.
  - App-level env vars (`app_env_vars`) merged into the DO env with the same
    precedence functions use (per-DO override > app-level, platform always wins).
    Set once at app level (`manage_app action: "update_env"`) and every DO and
    every function in the app inherits it.
  - `BUTTERBASE_INTERNAL_FN_KEY` auto-injected so DO classes can call sibling
    functions with a working bearer.
  - `PATCH /v1/:appId/env` now redeploys the DO Worker when the app has active
    DO classes so the change reaches running DOs immediately.
- **Clone**: `app_env_vars` are copied from source to dest on `manage_app action: "clone"`.
  Preflight response gains `app_env.keys[]` so cloners see the app-level keys
  they'll inherit. Reserved `BUTTERBASE_*` prefix is now rejected on
  `manage_durable_objects action: "set_env"` (was previously function-only).
- **Functions**: App-level environment variables. Set a key once at the app level and every function inherits it via `ctx.env.<KEY>`; per-function values still override on collision, and platform `BUTTERBASE_*` values always win. Managed via `manage_app` MCP actions `get_env` / `update_env`, control-api `GET`/`PATCH /v1/:appId/env`, or the dashboard's App Settings → Environment variables card. Reserved-prefix (`BUTTERBASE_*`) keys are rejected at both app-level and per-function PATCH endpoints. Cache invalidation fans out to every function in the app in one request; values are AES-256-GCM encrypted at rest and never returned by any GET endpoint or logged in any audit event.
- **CLI**: `bb keys generate --app <id>` flag (required when `--scope app`; auto-resolved from a `bb.config` in the current directory when absent).
- **control-API / dashboard-API**: `POST /api-keys` body accepts `key_scope`, `target_app_id`, `additional_scopes`.
- **MCP**: `manage_auth_config:generate_service_key` accepts `key_scope` and `additional_scopes`; requires `app_id` when `key_scope === 'app'`.
- **Dashboard**: "Generate API key" dialog: scope radio (account / this app) + app picker + advanced scopes disclosure + scope summary on success.
- **MCP**: `manage_app` action `resume`. `GET /v1/:app_id/config` and the pause endpoint now return `paused_by`; `APP_PAUSED` 503s include `details.paused_by` and explain automatic idle pauses without attributing them to the owner. Resuming an automatic idle pause on a free plan returns 402 `APP_RESUME_REQUIRES_UPGRADE`, and an owner pause over it keeps the idle label.

### Changed

- **Paused apps show a paused page; visit counts are human-only.** A paused app's frontend now shows a neutral "This project is paused." page (HTTP 503, not indexed) instead of the site; Durable Object paths keep working. Frontend visit counts now include only human page loads: crawlers, link previews, HTTP libraries, prefetches and asset requests are no longer counted.
- **Pause now covers every app-scoped API.** A paused app returns 503 `APP_PAUSED` on every app-scoped API (data, auth, KV, functions, agents, RAG, people, the durable objects and edge SSR management APIs, storage, realtime) for everyone except the app's owners and org members using a dashboard session or API key on non-public routes. Realtime sockets are closed, websocket triggers and auth hooks don't run, the function runtime refuses the app's functions, and queued RAG ingestion waits. Template listing and cloning are unaffected. Visitors to a paused app's site see the paused page (see below); Durable Object paths keep serving. This is what the kill-switch always claimed; previously only some routes honoured it.

### Fixed

- **Substrate**: entity removal is now recoverable and auditable. `retire_entity` soft-deletes an entity (`deleted_at`); entity reads hide retired rows unless `include_deleted=true`. Hard removals — `delete_entity`, `merge_entities`, and out-of-band SQL — are recorded in `entity_removals` with the ledger `action_id`, readable via `GET /v1/me/substrate/removals` and MCP `manage_substrate` action `list_removals`. Canonical-key upserts are serialized with an advisory lock, and `update_entity`/`patch_entity` accept canonical-key updates so a malformed key can be repaired. Ledger reads hide no-op rows (`result.changed: false`) unless `include_noops=true`; `status=approved` means a human approved the action (`approved_at`), not a resting state. Propose rejects dangling `source_artifact_id`/`related_decision_id`/`supersedes` ids with 400 `VALIDATION_INVALID_REFERENCE`, naming the field; MCP validation errors now include `field` for unknown top-level arguments.
- **KV / integrations / operator**: `manage_kv` `get` and `mget` accept `raw: true` to read stored JSON text (writes reject it), `mget` returns keyed results, and `ctx.kv.mget` raises `KvError` naming the key on decode errors. `manage_integrations` action `execute_action` accepts `tool_slug` as an alias for `tool_name`; `execute_read` is Office-only. The operator loop reports sandbox failures as `{ ok: false, code, verification: 'unavailable', remediation }` (provider 401s classify as `sandbox_auth_failed`), and `proposal_incomplete` names the offending field.
- **Office proposals**: prepared reviews accept optional owner-facing `title` and `summary` from the operator, and the operator prompt requires business language instead of tool, function or HTTP vocabulary. Review cards lead with those words; function metadata (`description`, `agent_tool_description`, cron schedule) supplies a plain-language fallback, and method/header names move into the collapsed request inputs. Blocked preparations with no stored explanation now show the recorded request and a `target_unavailable` blocker.
- **Move app**: moving an app to another region now copies the whole app record. Previously a move reset the pause state, organization, frontend backend, anon key and access/AI/JWT settings.
- `AUTH_IMPERSONATION_FORBIDDEN` is now reachable from public surfaces: users can mint the app-scoped service keys needed to call functions with `auth: required` via `X-Butterbase-As-User`, instead of needing to re-run `journey-deploy`.

---

- **MCP**: `create_agent`, `update_agent`, `delete_agent`, `get_agent`, `list_agents`, and `validate_agent_spec` are removed. Use `manage_agents` with `action: "create" | "update" | "delete" | "get" | "list" | "validate"`.
- **MCP**: `move_app`, `move_app_status`, and `teardown_source_replica` are removed. Use `manage_app` with `action: "move" | "move_status" | "teardown_source_replica"`.

Migration is mechanical — the new actions take the same parameters as the standalone tools they replace, plus the `action` discriminator.

### Added

- **Runtime**: `ctx.caller` on every function invocation surfaces validated caller identity — `{ type: 'service_key' | 'end_user_jwt' | 'loopback' | 'anonymous', keyId, scope, userId }`. Use this instead of parsing `req.headers.authorization` by hand for audit logging or in-function policy checks. `keyId` is a non-secret api-key row id safe to log; `userId` is the user the request is acting on behalf of (propagated through `ctx.invoke` chains and `X-Butterbase-As-User` impersonation). See `core-concepts/functions` → Server-to-server function calls.
- **Runtime**: `ctx.invoke('fn-name', body, opts?)` for same-app function-to-function calls. Authenticated with the per-app internal function key (auto-injected, never exposed via `ctx.env`), `ctx.user.id` propagates automatically to the callee, `ctx.caller.type === 'loopback'`. Cycle guard caps chains at depth 4; the 5th hop throws synchronously with `ctx.invoke loop limit exceeded`. Returns a standard `Response`.
- **Runtime / control-api**: per-function impersonation gate via `X-Butterbase-As-User`. App-scoped service keys (`bb_sk_*` with `app:<this-app>` scope) and same-app loopbacks may set this header; the runtime populates `ctx.user.id` with the asserted id before invoking. The gate is per-function (`app_functions.allow_service_key_impersonation`, default `true`) — flip to `false` on admin-only or billing-webhook handlers and the platform 403s any `X-Butterbase-As-User` header on those endpoints at the edge. End-user JWTs and keys scoped to other apps cannot impersonate. Audit rows on impersonated invocations carry `event_data.impersonated_user_id` for downstream "what was done as me" surfaces.
- **MCP / CLI / SDK / dashboard**: `allow_service_key_impersonation` exposed end-to-end. `deploy_function` accepts the field at deploy time; `manage_function` gains a new action `update_settings` (and the underlying `PATCH /v1/{app_id}/functions/{name}/settings`) to flip it without redeploying code; `bb functions deploy --no-allow-impersonation` for the CLI; `apiClient.updateFunctionSettings()` in `@butterbase/sdk`; a "Security — Service-key impersonation" toggle on the function detail page in the dashboard with cache-invalidation so the new value takes effect immediately.
- **Shared types**: new `FunctionCaller` interface in `@butterbase/shared` mirrors `ctx.caller`. Importable from user function code that wants types on the runtime context.
- **Runtime migration**: `024_function_impersonation_flag.sql` adds `app_functions.allow_service_key_impersonation BOOLEAN NOT NULL DEFAULT true`. Defaults preserve pre-Phase-2 behavior — existing functions keep working without any code changes.

### Changed

- **Clone job**: auto-mints **one** `bb_sk_*` per cloned app instead of one per function. Previously the clone replay minted a distinct key per function, with the label `Auto-mint for clone (<dest_app_id>/<fn_name>)`; cross-function calls that compared the bearer to `ctx.env.BUTTERBASE_API_KEY` therefore 401d because each fn's env held a different key. The new shape labels the key `Auto-mint for clone (<dest_app_id>)` and writes the same value into every fn's env. Existing already-cloned apps are not retroactively fixed by this change — run `scripts/backfill-consolidate-clone-keys.ts` against the affected runtime DBs to consolidate retroactively.

### Deprecated

- **User `INTERNAL_TOKEN` pattern**: apps that plumb a shared secret between
  functions and their DOs for auth (`Authorization: Bearer ${INTERNAL_TOKEN}`)
  should migrate to `ctx.invokeDO(...)` and the injected
  `x-butterbase-internal-caller` header. The old pattern continues to work but
  the shared secret is no longer necessary — the platform now provides the
  auth boundary.
- **Templates / user code**: the bearer-equality auth pattern in function code is deprecated. Code that compared `req.headers.get('authorization') === \`Bearer ${ctx.env.BUTTERBASE_API_KEY}\`` to decide whether to trust an `as_user_id` body field worked only when every caller and callee shared one key — a coincidence the clone job no longer (and arguably never should have) guaranteed. Replace with `ctx.user.id` (impersonation is now a platform concern, gated per-function) or `ctx.invoke('fn-name', body)` for same-app calls (no bearer involved). The platform will keep accepting the old pattern for back-compat in this release; it will not be removed without a separate breaking-change notice.

### Operational

- **Backfill script**: `scripts/backfill-consolidate-clone-keys.ts` scans every runtime DB for apps whose functions disagree on the value of `BUTTERBASE_API_KEY` / `BB_SUBSTRATE_KEY` and rewrites every function's env to one canonical value (the alphabetically-first existing value — deterministic, no new key mint). Dry-run by default; `--fix` to apply; `--app <id>` to scope to one app. Safe to run multiple times (idempotent), and does not revoke the displaced api_keys rows (orphan revocation is a separate ops task).

- **Runtime**: function `ctx` now surfaces platform-known values so user code doesn't have to set them as env vars by hand. Two parallel surfaces, same source of truth:
  - Flat `ctx.env.BUTTERBASE_*` (muscle-memory `Deno.env`-style):
    - Always present: `BUTTERBASE_APP_ID`, `BUTTERBASE_API_URL`, `BUTTERBASE_APP_NAME`, `BUTTERBASE_REGION`, `BUTTERBASE_ANON_KEY`.
    - Present when configured (omitted otherwise — branch with `typeof === "string"`, not empty-string checks): `BUTTERBASE_FRONTEND_URL`, `BUTTERBASE_SUBDOMAIN`, `BUTTERBASE_STRIPE_ACCOUNT_ID`, `BUTTERBASE_AI_DEFAULT_MODEL`.
  - Structured `ctx.app = { id, name, ownerId, substrateUserId, region, subdomain, anonKey, allowedOrigins, frontend, auth, ai, billing }` with optional sub-objects (`frontend`, `ai`, `billing`) set to `null` when unconfigured. `ctx.app.auth` is always present (`{ accessTokenTtl, refreshTokenTtlDays, hookFunction }`). `ctx.app.substrateUserId` is the linked substrate user id (or `null` when the app is not substrate-linked — `ctx.substrate` is omitted in that case for the same reason).
  - Per-invocation `ctx.request = { id, ip, country, functionName }` derived from `X-Request-Id` / `Fly-Client-Ip` / `Cf-Connecting-Ip` / `X-Forwarded-For` / `Cf-Ipcountry` / `Fly-Region` headers.
  - Platform keys are injected **after** user `envVars` so user-set vars can't shadow them. No new infra; one extended `apps` SELECT in `function-loader.ts`. See `core-concepts/functions` → Platform context.

## [0.3.0] - 2026-06-08

### Added

- **Agents** — multi-step LLM workflows defined declaratively as a graph spec (`spec_version: "1"`), with `llm` / `tool` / `end` nodes, edges, and a `tools` block that combines built-in tools, MCP servers, and user functions. Runtime persists checkpoints between steps so runs resume; events stream over SSE/WebSocket.
- `services/agent-runtime` — Python service that compiles and executes graph specs. Calls upstream models through the existing AI gateway (no separate per-agent keys), enforces per-agent limits (steps, tool calls, parallel tools, wall clock, human timeout), emits `run_start`, `node_start/end`, `tool_call_start/end`, `llm_token_usage`, `run_paused`, `run_cancelled`, `run_failed`, `run_end`.
- Agents REST API on `control-api`: agent CRUD + `validate`, runs (`POST /runs` with body-hash idempotency, `GET`, `cancel`, `resume`, `events.json`, SSE `events`), public-mode runs for `visibility: "public"` agents (with one-time stream tokens, SSE + WebSocket), and MCP-server registration (`list/add/delete/probe`).
- **Function-as-agent-tool**: `app_functions.agent_tool`, `agent_tool_description`, `agent_tool_mode` (`read_only` | `read_write`), `agent_tool_exposed_to` (`developer_only` | `end_user`). The Python runtime loads any function with `agent_tool=true` that's listed in the agent spec's `tools.functions[]`. `read_write` tools pause the run for human approval before mutating.
- **Multi-trigger functions** — functions can now declare multiple triggers as `triggers: [{type, config, enabled}]` (one per type, enforced by a DB unique index). New trigger types `s3_upload` and `webhook` join the existing `http`, `cron`, `websocket`. The webhook handler generates a signed URL and routes verified inbound payloads to the function.
- MCP server agent tools (6): `list_agents`, `get_agent`, `create_agent`, `update_agent`, `delete_agent`, `validate_agent_spec`. `deploy_function` and `manage_function` gain `agent_tool*` parameters and the canonical `triggers` array (legacy singular `trigger` retained).
- CLI: `butterbase agents list|get|create|update|delete`. `butterbase functions deploy` gains `--agent-tool`, `--agent-tool-description`, `--agent-tool-mode`, `--agent-tool-exposed-to`. `butterbase functions list` shows trigger types and a 🤖 marker for agent-exposed functions.
- SDK (`@butterbase/sdk`): `DeployFunctionParams` / `FunctionSummary` / `FunctionDetails` extend a shared `AgentToolFields` mixin; `FunctionSummary.triggers` is the canonical plural array.
- `runtime-plane` migration 020 drops the dead `agents.byok_override` column (added but never read by routes — BYOK is handled at the AI router, not per-agent).
- Docs: new `core-concepts/agents`, `getting-started/agents-quickstart`, `api-reference/agents-api`. Refreshed `core-concepts/functions` and `api-reference/functions-api` for the multi-trigger cutover and `agent_tool*` fields. CLI doc updated with `bb agents` and the new `bb functions deploy` flags.
- Example bundles in `Examples/agents/`:
  - `support-readonly` — triage → answer LLM nodes calling a `read_only` function tool.
  - `approval-hitl` — single LLM node with a `read_write` tool; demonstrates the `run_paused` → approve/deny flow.
  - `mcp-docs` — external MCP server (Stripe docs) referenced via `tools.mcp_servers`.

### Changed

- **`POST /v1/{app_id}/functions`** now canonically accepts `triggers: [{type, config, enabled}]`. The legacy singular `trigger` is still accepted and normalized server-side to a 1-element array via `normalizeTriggers()`. `GET /functions` and `GET /functions/{name}` return the plural `triggers` field; the legacy singular `trigger` is no longer in the response.
- SDK admin types: `FunctionSummary.trigger?: FunctionTrigger` → `triggers?: FunctionTrigger[]`. Response-shape tests updated; request-shape tests retain the singular shorthand to exercise the back-compat shim.
- MCP `manage_function` list response type declares `triggers[]` to match the actual API response.

### Fixed

- `cli functions list` previously read `func.trigger?.type` (which is no longer in the response), causing a literal "undefined" to print. Now reads `triggers[].type` joined.
- Dashboard `FunctionsPage` and `FunctionDetailPage` previously crashed in render on the singular `fn.trigger.type` after any mutation refetch returned the new plural shape. Pages now consume `triggers[]` directly and support add/remove of all 5 trigger types in the editor — no more silent downgrade of webhook/s3_upload/websocket triggers to HTTP on save.
- Dashboard agent editor: model dropdown reads from `useAiCatalog(appId)` (the same source as `AiModelsPage`) instead of a hardcoded 5-entry list, so newer / app-configured models actually appear.
- Dashboard agent editor: cross-references `graph_spec.tools.functions[]` against `useFunctions(appId)` and surfaces a yellow warning when a referenced function either doesn't exist or has `agent_tool=false` (runtime would silently drop these — now caught before save).
- `manage_app` MCP tool tests updated for the consolidated `link_substrate` / `set_clone_webhook` / `unlink_substrate` actions.

### Removed

- `agents.byok_override` column (runtime-plane). Never read by control-api agent routes or the Python runtime; the dashboard's BYOK toggle has also been removed. BYOK as a user-facing concept no longer exists for agents — the platform-level BYOK infrastructure (AI router, key encryption tables, billing attribution) is untouched.

## [0.2.0] - 2026-05-25

### Added
- **Key-Value Store** — first-class KV primitive across SDK (`ctx.kv`), REST (`/v1/:app_id/kv/*`), CLI (`butterbase kv …`), and MCP (`manage_kv`). Regional (us-east-1, us-west-2), per-app quota-protected, `move_app`-aware. See `docs/kv`.
- Customer dashboard KV tab — usage, expose rules, key browser, recent errors.
- Admin dashboard KV page — cluster health, top apps, hotspots.
- `audit_logs` table + `kv-audit-writer` plugin recording every 4xx/5xx KV response.
- Bytes-on-TTL sidecar size index for accurate storage counters across expirations.

### Fixed
- `resolveKvAuth` accepts platform-owner JWTs as apiKey identity (unblocks dashboard KV tab).
- Service-key validation runs before dev escape hatch (MCP/CLI calls now attribute to real owner).
- `PUT /v1/:app_id/kv/_expose` bulk-replace endpoint (unblocks dashboard expose-rule save).
- MCP api-client handles 204 No Content responses without throwing.

## [0.1.0] - 2026-05-20

Initial open-source release.

### What's in the box

- `services/control-api` — Fastify-based control plane for apps, auth, storage, functions, AI gateway
- `services/mcp-server` — Model Context Protocol server exposing backend operations as tools
- `services/agent-runtime`, `services/deno-runtime`, `services/build-runner` — function and frontend execution
- `services/storage-indexer` — async storage indexing
- `services/docs` — public documentation site
- `packages/sdk`, `packages/cli`, `packages/plugin`, `packages/shared` — client surfaces and shared types
- `dispatch-worker`, `bb-placeholder` — Cloudflare Workers infrastructure
- `db/control-plane`, `db/runtime-plane`, `db/data-plane` — schema migrations
- Self-hoster docs, examples, runbooks, e2e tests

### Prior development

Butterbase was developed privately from 2026-02 through 2026-05 by NetGPT Inc. This OSS release represents the data-plane core; multi-region orchestration, billing logic, AI router upstream provider adapters, and managed-service dashboards remain in a private cloud repo that consumes this repo as the source of truth.

### Credit

Lead developer: Kenneth ([@kcflexigbo](https://github.com/kcflexigbo))
