# Project context — read this first

This file carries the reasoning behind dbportal so that anyone (or any tool) picking up
the repo can continue without the original conversation. Keep it current: when a decision
here changes, edit it in the same PR.

## 1. Where dbportal came from, and why it is not a fork

dbportal is a **snapshot** of [LibreDB Studio](https://github.com/libredb/libredb-studio)
0.16.0, MIT, taken on 2026-09-12. Attribution is in [NOTICE.md](../NOTICE.md) and the
original copyright line is kept in [LICENSE](../LICENSE). It is not a fork and does not
track upstream.

Findings from the evaluation that led to the snapshot:

- Upstream is a one-person project (≈77 % of commits by one maintainer, 121 releases in
  nine months, still 0.x). Its governance layer ("LibreDB Platform") is a closed beta with
  no public code and no roadmap. Waiting for it is not a plan.
- The parts we need are exactly the parts upstream does **not** have (see §3). The parts
  upstream has — the editor, the 16 drivers, OIDC, the Helm chart, 250k lines of tests —
  are the parts worth keeping. Forking and rebasing against weekly releases of a monolith
  would cost more than it returns; a snapshot with occasional cherry-picks of driver fixes
  is the right trade.

## 2. What the product is

A shared web portal for running database work, deployed once next to the databases:

- **Production** — SRE/DevOps run operational tasks (inspect, kill sessions, vacuum, fix
  data) and every statement is attributable to a person.
- **Staging** — developers get real power (`DELETE`, `DROP`, exports) without a shared
  password, and every statement is still recorded.
- **Both** — datasources are configured **once**, by an admin, with credentials injected
  from a secrets manager. Nobody types a database password; nobody creates their own
  connection.

It replaces Adminer-style tools and raw bastion/SSH access for the browser use case. It
does **not** replace database-side audit (pgAudit) or a wire-protocol proxy — both remain
recommended alongside it.

## 3. What the snapshot does *not* do yet (the gaps that define the roadmap)

Verified in code, not from the README:

| Gap | Where | What actually happens today |
|---|---|---|
| Two-role RBAC | [`src/lib/auth.ts`](../src/lib/auth.ts) — `type Role = "admin" \| "user"` | Seed YAML supports `roles: ["admin"]` / `["*"]`. No groups, no per-datasource read/write matrix. |
| Static shared credentials | [`src/lib/db/factory.ts`](../src/lib/db/factory.ts) — provider cache keyed by connection | Every user shares the database role; the database's own logs cannot name the person. (§4.3 labels the pool per person; §4.5 issues a credential per person through Vault.) |
| Masking is client-side | [`src/lib/data-masking.ts`](../src/lib/data-masking.ts) | Column-name regex in the browser; `salary AS x` escapes it; the API returns raw values. (§4.7 moves the rules to the server; the alias escape remains, see there.) |
| Only the AI agent path is policy-checked | [`src/lib/db/operations/execution.ts`](../src/lib/db/operations/execution.ts) — `executeAuditedOperation` | Policy → audit → budget → driver pipeline exists, but only for agent runs and only on PostgreSQL/SQLite/DuckDB. It is the best piece to generalise to the human editor path. |

## 4. Roadmap, in order, with the intended design

### 4.1 Datasources are created by admins only, and shared — done

Two steps. The first closes the hole; the second delivers the product.

**Step A — close the client-supplied connection path — done:**
- `resolveConnection` refuses `body.connection` for any role but `admin` with
  `SeedConnectionError(403)` before a provider is built, and records the denial through
  `auditRoleDenial` ([`src/lib/api/role-denial.ts`](../src/lib/api/role-denial.ts), target
  `connection:client-supplied`, reason `insufficient_role`). The helper moved out of
  `require-session.ts` because that module reaches the resolver through `errors.ts`.
- UI: `Studio.tsx` derives `openConnectionEditor` / `editConnection` /
  `duplicateConnection` from `isAdmin` and hands `undefined` to the sidebar, the mobile
  header, the mobile connections tab and the command palette; each drops its control.
  The managed list is untouched.
- The list follows the rule too: `GET /api/connections/managed` returns only `managed:true`
  seeds (and no pending sample) to a non-admin session, and `useConnectionManager(storageReady,
  localConnections)` skips browser-stored connections and editable seed copies when the flag
  is false. `Studio` passes `isAdmin`, which is false until `/api/auth/me` answers, so every
  session starts on the managed list and an admin's own connections join a moment later -
  the other order would open a non-admin's stored connection and greet them with the 403.
  The built-in samples (`managed:false` seeds) are therefore admin-only by construction.

**Step B — server-side shared datasources — done:**
- Store: [`src/lib/datasources/store.ts`](../src/lib/datasources/store.ts). A record is a
  `SeedConnection` (same zod schema, same `${ENV_VAR}` credential resolution) plus who
  wrote it and when, persisted in `user_storage` under the reserved owner
  `shared:datasources` in the `connections` collection — so it inherits credential
  encryption from the one choke point every storage write passes through, with no second
  table and no second encryption path. `login()` refuses to mint a session for that owner
  id. Needs `STORAGE_PROVIDER=sqlite|postgres`; on `local` the API answers 503 and the
  seed YAML alone is served. Reads are cached 5 s; writes refresh the cache.
- One list: `getManagedConnections()` = seed YAML first, then the store; the YAML wins an
  id collision (version control is the operator's explicit statement), and a store that
  cannot be read costs only the runtime records. A shared datasource is always
  `managed: true` and is opened by the same `seed:<id>` handle as a YAML one.
- API: `GET/POST /api/admin/datasources`, `PUT/DELETE /api/admin/datasources/[id]`
  (admin-only, role denials audited, every mutation a `managed_connection` audit event,
  secrets never returned — the view says `hasPassword` / `passwordEnv`). An update that
  omits a secret keeps the stored one. `POST` refuses an id the YAML declares (409).
- UI: `/admin/datasources` ([`DatasourcesTab`](../src/components/admin/tabs/DatasourcesTab.tsx)),
  grouped by **environment** (production → staging → development → local → other), the
  YAML datasources listed read-only beside the runtime ones. The editor is the studio's
  `ConnectionModal` with `heading` / `submitLabel` / `extraFields` (roles, secret note);
  it tests the connection before saving, and `resolveConnection` resolves an admin's
  `${ENV_VAR}` reference in that test so the value never travels through the browser.
- **Closed (2026-09-13):** no route reads a connection object any more. `resolveConnection`
  takes `connectionId` only (a `connection` field is a 400 for an admin and an audited 403
  for anyone else); the one exception is `POST /api/db/test-connection`, which tests an
  admin's DRAFT through `resolveDraftConnection` before the datasource is saved. The browser
  always sends a reference (`buildConnectionPayload`), the connection manager lists the
  server's answer alone (no browser-stored rows, no seed copies, no `dismissed_seeds`), the
  built-in samples are `managed: true`, and the studio's "+" takes an admin to
  `/admin/datasources`. `ConnectionModal` now lives only on that page.
- Cleanups done (2026-09-13): `resolveAgentRunConnectionId` is the seed reference and nothing
  else (the copy-vs-seed comparison, its relevance maps and the served-seeds plumbing are
  gone), and the browser no longer holds a `connections` list or `dismissed_seeds` — the
  storage facade lost those methods, the sync hook those collections. The `connections`
  collection itself stays: the shared datasource store keeps its records there.

### 4.2 Server-side audit of every execution — done, persisted (§4.27)

- [`src/lib/audit-execution.ts`](../src/lib/audit-execution.ts): `auditExecution(context,
  invoke)` wraps the provider call in `query`, `multi-query` (one record per statement) and
  `transaction` (begin/commit/rollback/query); `maintenance` already had its own event. One
  `query_execution` event per execution: person, datasource, action, outcome, duration,
  address, and on failure a closed reason derived from the driver error's CLASS
  (`query_error`, `query_timeout`, `query_cancelled`, `database_auth_error`,
  `database_config_error`, `execution_failed`) — never its message. A failing sink is
  logged and never turns a finished query into a 500; the error is rethrown untouched.
- The statement is recorded only under `AUDIT_INCLUDE_SQL=true`: the wrapper puts it in
  `details` under that flag alone, and `toAuditLine` copies `details` to a `statement` key
  only for `query_execution` events under the same flag — every other event's `details`
  stays off the line. URI-credential-redacted like any field and bounded to 32 000
  characters (`MAX_AUDIT_STATEMENT_LENGTH`, §4.21) rather than the 254 of every other field,
  so the trail holds the whole of a script the bot API accepts.
- The admin Audit tab's Queries and Stats read `GET /api/admin/audit?type=query_execution`
  (the server's buffer), not the admin's own browser history; a list without statements
  says which flag turns them on.
- Persistence: with `STORAGE_PROVIDER=sqlite|postgres`, every event is also appended to an
  `audit_events` table (id, ts, type, JSON of the sanitized event) — append-only by
  contract, no update or delete anywhere, unreachable through the per-user storage routes.
  The sink is registered at boot ([`src/lib/audit-persistence.ts`](../src/lib/audit-persistence.ts))
  and is fire-and-forget: the stdout line is already out, and a store that is down fails
  the event (logged) and never the request. `GET /api/admin/audit` reads the store when
  there is one (`source: "store"`) and the per-process ring buffer otherwise. On `local`
  the stdout pipeline remains the only durable channel.

### 4.3 `application_name` per user — done

Every route obtains its provider with `{ applicationName: applicationNameFor(user) }`
(`<user>@dbportal`, 63 chars, ASCII — [`src/lib/db/application-name.ts`](../src/lib/db/application-name.ts)),
and `getOrCreateProvider` caches **one pool per (datasource, person)** under that label,
capped at `PER_USER_POOL_MAX = 3` connections unless the caller sized it. PostgreSQL gets
`application_name`, MySQL `connectAttributes.program_name`, SQL Server `options.appName`,
MongoDB `appName`; the other engines ignore the option. So `pg_stat_activity`, pgAudit,
`session_connect_attrs`, `sys.dm_exec_sessions` and `currentOp()` name the person behind
the shared role — a second audit trail the database keeps itself. A side effect worth
knowing: a transaction opened by one person no longer shares its pool with another's.
`removeProvider(connectionId)` closes the shared pool and every person's pool for it.

### 4.4 Access rules: groups, and who may write — done

Deliberately two lists and one vocabulary, nothing more ([`src/lib/access.ts`](../src/lib/access.ts)):

- A session's **principals**: `*`, its role, and `group:<name>` for each group the identity
  provider put in the token (`OIDC_GROUPS_CLAIM`, default `groups`; bounded to 50 × 64
  chars before signing; local accounts have none). Carried in the JWT, so no store is
  consulted per request.
- A datasource's `roles` (who may open — the list the YAML always had, now accepting
  `group:<name>`) and `writeRoles` (who may write; absent = everyone who can open, `[]` =
  nobody, administrators included).
- Enforcement, server-side, before the provider: `assertWriteAllowed`
  ([`src/lib/api/write-gate.ts`](../src/lib/api/write-gate.ts)) in `query`, `multi-query`
  (whole script judged first), `transaction` (the statement, not the envelope) and
  `maintenance` (every operation writes). A read is SELECT / read-only WITH / SHOW /
  DESCRIBE / EXPLAIN-of-a-read; an engine without SQL text is refused entirely under a
  read-only rule. Refusal: 403 + audited `permission_denied` / `read_only_datasource`.
- Defense in depth where the engine has it: a read-only session's pool is opened with
  `default_transaction_read_only=on` on PostgreSQL (cache key `::ro`), so a SELECT calling
  a writing function is refused by the database. Other engines rely on the gate.
- UI: `GET /api/connections/managed` reports `readOnly` per session (the sidebar badge);
  the datasource editor takes group names and a write mode (everyone / admins / nobody;
  a custom rule from the API or YAML is shown and kept).

### 4.5 Ephemeral credentials (Vault) — done

A credential reference the datasource carries instead of a value, resolved on the server
when the datasource is opened — the value never sits in the seed file, the store, or the
browser ([`src/lib/vault/`](../src/lib/vault/), docs/SEED_CONNECTIONS.md "Vault references"):

- `vault:kv:<mount>/<path>#<key>` — a KV v2 field, read once per `VAULT_KV_TTL_MS`.
- `vault:db:<mount>/<role>` — the database secrets engine issues a user + password with a
  lease, **per person** (cache key `<role>::<username>`), re-issued at 80% of the lease.
  Each issue is a `credential_issued` audit event (success or `credential_provider_failed`),
  which joins the database's own log (it names the issued user) to the person.
- No client library: two GETs with a token header (`VAULT_TOKEN` or `VAULT_TOKEN_FILE`, read
  per call), a per-request timeout, errors that name the path and never the token or a value.
- Wiring: `resolveConnection` and `resolveDraftConnection` resolve references after `${ENV}`
  ones; a Vault failure is a 503 that names the datasource (Vault's words stay in the server
  log), a malformed reference a 400. `getOrCreateProvider` replaces a cached pool whose
  user/password/connectionString differ from the freshly resolved connection, the same way
  it already did for a changed `queryTimeout` — that is what makes a re-issued lease reach
  the pool before Vault revokes the old user. The cache lives on `globalThis`
  (`Symbol.for("dbportal.vault-cache")`) for the same reason the audit sink does.
- Deliberately not done: lease renewal (`sys/leases/renew`) — re-issuing is one code path
  and Vault revokes the old user on its own.
- **Added 2026-09-16, for a deployment without an injector:** the token is renewed by the
  server itself (`auth/token/renew-self` at half of each lease, so a periodic token lives as
  long as the server; a 400 is a token Vault does not renew and is not asked again, a 403 or
  a failure is asked again in a minute; `VAULT_TOKEN_RENEW=off` for a token an injector
  renews). **Since 0.9.1 the renewal runs from boot, in every role** (`startVaultTokenRenewal`,
  a one-minute tick from `instrumentation.ts`): it used to run only inside a Vault read, and
  a read happens only when a Vault-backed datasource is resolved past the five-minute
  credential cache, so a quiet weekend on a 24-hour periodic token expired it before
  anything asked - every Vault datasource then failed at once. The first tick at boot also
  makes an already-expired token a warning in the process's first minute; or an AppRole (`VAULT_ROLE_ID`,
  `VAULT_SECRET_ID`, `VAULT_APPROLE_MOUNT`) logged in at first use and again at 80% of the
  token's lease or on a 403, one login at a time, the session on `globalThis`
  (`Symbol.for("dbportal.vault-session")`); and, for a Vault on an internal name, the Vault
  CLI's own `VAULT_CACERT` (a PEM file or the PEM text) and `VAULT_SKIP_VERIFY`, carried by an
  undici dispatcher on the Vault requests alone, never the process-wide switch. The
  readiness probe goes through the same dispatcher and needs no token. Kubernetes auth is
  still left to the injector.

### 4.6 Approval flow — done

A write on a datasource declared `writeApproval: true` runs only inside an open **write
window**; otherwise it becomes a pending request and does not run
([`src/lib/approvals/`](../src/lib/approvals/), docs/SEED_CONNECTIONS.md "Writes that need a
reviewer"). Deliberately a window and not "execute on approval": the reviewer grants a
person bounded access (1–240 min, default 15), and the person, who is present, runs the
statement again and sees the result — the server never executes a stored statement on
someone's behalf later.

- Gate: `assertWriteAllowed` (§4.4) gained the step after the read-only check: a write on
  such a datasource looks for an approved request of this person with `windowUntil` in the
  future, else creates the pending request (one per person and datasource, statement bounded
  to 4 KB, the first offending statement of a script) and throws `ApprovalRequiredError` →
  403 `APPROVAL_REQUIRED` with the request, plus an audited `permission_denied` /
  `approval_required`. Maintenance goes through the same gate now.
- Store: `approval_requests` table beside `audit_events` in both server stores; without a
  server store the write is a 503 that says what to configure. Reviewers: the datasource's
  `approverRoles` or administrators (`canApprove`); nobody reviews their own request.
  `defaults.approverRoles` in the seed file is the fleet's reviewer list written once:
  every datasource without its own inherits it — a seed connection at load (`mergeDefaults`)
  AND one created in the Admin UI (`collectDeclared` fills it the same way). The sheet shows
  the reviewer field only when `writeApproval` is on (`DatasourcesTab`), so a datasource held
  by a GUARDRAIL alone (write approval off) has no way through the UI to name non-admin
  reviewers, and a blank field is admins-only either way — so without this fleet inheritance
  those datasources stay admins-only and silently exclude the bot's decision relay (§4.59).
  One with its own list keeps it. A seed may declare ONLY `defaults` and no `connections` (an
  empty list is valid) to set this fleet-wide and leave every datasource to the Admin UI. The
  default must name at least one role (schema `.min(1)`): an empty default would be inherited
  everywhere and, since `matchesAccess([])` is false for all, leave those datasources
  reviewable by no one, admins included — omit it to keep the admins-only default. Two bounds.
  Whoever it names can see in the Approvals queue the pending statements of every inheriting
  datasource, even ones they have no `roles` access to — reviewing a statement means reading
  it. And it is fleet-wide, NOT environment-scoped: a blank field on a PRODUCTION store
  datasource inherits it too, so the default's reviewers can approve production write-windows —
  name reviewers explicitly on any datasource that should differ.
  `GET /api/approvals` (reviewer's list, `?scope=mine` for one's own), `GET/POST
  /api/approvals/[id]` (`{ decision, windowMinutes?, note? }`).
- Audit: `approval_decision` event with `approvalId` + `reviewer`; every execution inside the
  window carries both on its `query_execution` line (`approval_id`, `reviewer`) — "who let
  this run" without joining two systems.
- UI: the tab parks the request (`QueryTab.approval`) and shows the waiting state in the
  result area; `useWriteApprovals` polls the request every 5 s while it waits, toasts the
  decision, and holds the windows this person has (read once on load); the toolbar shows
  the countdown chip (DESIGN.md "Write window"), 00:00 in the denied palette once closed.
  Admin → Approvals lists pending requests with the statement and approves for 15/60/240
  min or rejects. The datasource editor has a "Writes need approval" checkbox.
- Not done: reviewer notifications (the list is polled by the page), and a reviewer UI
  outside the admin area for group approvers (the API already admits them).

### 4.7 Server-side masking — done

The rules did not change; where they run did ([`src/lib/masking/store.ts`](../src/lib/masking/store.ts)):

- One masking configuration, an administrator's, held in the server store under the
  reserved owner `shared:masking` (`GET/PUT /api/admin/masking`, validated: bounded lists,
  every column pattern a regex that compiles) and read by every session (`GET /api/masking`)
  so the grid's badges and reveal offer follow the same rules. Without a store, or with
  nothing saved, the built-in defaults apply — a deployment that configured nothing still
  masks the obvious columns.
- `maskResult` runs in the query, multi-query and transaction routes before the rows leave
  (`masked: string[]` names the columns); a plan is not rows and is not masked. The browser
  never receives a value the rule masks.
- Reveal is a request (`reveal: true`), granted to the roles the configuration names
  (`roleSettings.*.canReveal`), refused with a 403 otherwise, and audited as
  `masking_reveal` naming the columns — never the values (DESIGN.md: "unmasking is itself
  an audited action"). The studio asks for it when someone who may reveal turns masking
  off; the admin Security → Masking page saves to the server.
- Still open, on purpose: matching is by result column name, so `salary AS x` still
  escapes it. Closing that needs the engine's origin metadata per column (PostgreSQL gives
  `tableID`/`columnID`, most engines give nothing), a different piece of work from moving
  the rules server-side; the alias is at least visible in the audited statement.

### 4.8 UI: configuration dialogs are side sheets (done)

The connection/datasource editor (`src/components/ConnectionModal.tsx`), the create-table
editor and the data-import wizard open in a **Sheet** anchored to the right edge at
**50 % of the viewport**, full height (`CONFIG_SHEET_CLASS` in
[`src/lib/ui/config-sheet.ts`](../src/lib/ui/config-sheet.ts), one string so the three
cannot drift; the mobile Drawer stays). A sheet keeps the list it was opened from visible,
gives a long form its full height, and does not fight the page for the centre. The
save-query prompt and the masking-rule dialog stay centred: they are one-field prompts,
not configuration. Requested 2026-09-13. The engine picker in that editor is a dropdown
(icon + name per option, disabled in edit mode) rather than the seventeen cards it was:
in a half-width sheet the cards pushed the form itself below the fold. In the studio the
sidebar has two named areas (requested 2026-09-14): **Connections**, holding the datasource
row (`ConnectionPicker`) whose popover lists what this session may open grouped by
environment, production first, with a search box always above them because a fleet has
many (`ConnectionsList`, also the mobile tab's list); and **Explorer**, the open datasource's object tree under a search box
that narrows the loaded rows (`filterRows`; folders stay, so what is not loaded yet can
still be opened). The admin
datasources page shows one **tab per environment** (production first, count on the tab)
instead of stacked sections: a fleet of a hundred datasources is read one environment at a
time. SSH profiles (§4.9) live under **Security → SSH profiles**, with the other settings
only an administrator sets, so the datasources page holds datasources alone.
Every admin section now opens the same way: the page wrapper's gutter
(`mx-auto max-w-7xl px-4 sm:px-6 py-6`), then `AdminSectionHeader` (brand icon, name, one
sentence, actions on the right), then content; sub-tabs share one pair of classes
(`src/lib/ui/admin-tabs.ts`). Monitoring, which used to be a full-bleed page with a header
bar and token family of its own, renders inside that frame, and the studio's `/monitoring`
route wraps the same dashboard in the admin shell's title bar and gutter, so the two never
drift apart. Screenshots of every page live in
`docs/screenshots/` (regenerated by `scripts/screenshots.mjs`) and are shown in the README.

### 4.9 SSH profiles — done

A datasource used to carry its own bastion block; ten datasources behind one bastion were
ten copies of the same key, and a managed datasource had no way to declare one at all. A
profile is now declared once — `sshProfiles:` in the seed file, or the admin page's
Security → SSH profiles tab, stored under the reserved owner `shared:ssh-profiles` with its secrets
sealed by the same encrypting layer as a tunnel's — and a datasource names it with
`sshProfile: "<id>"` ([`src/lib/ssh-profiles/`](../src/lib/ssh-profiles/)). `resolveConnection`
builds `sshTunnel` from the profile when the datasource is opened (secrets as values,
`${ENV_VAR}` or `vault:kv:` references), so the record never holds the key and the browser
never sees it; the editor's inline SSH panel became a profile select. A profile a datasource
names cannot be deleted (409); a seed-file profile is read-only in the admin page. Not done:
per-profile connection pooling across datasources — each datasource still opens its own
tunnel to the same bastion.

**Opened as the person (2026-09-16).** Bastions under OS Login give each person a user of
their own, and a shared profile credential hid that from the bastion's log. A profile marked
`personalIdentity: true` opens the bastion with the person's own identity when they have
one - their SSH user name, private key and passphrase, kept as one sealed record under their
own owner id in the server store ([`src/lib/ssh-identity/`](../src/lib/ssh-identity/),
`GET/PUT/DELETE /api/me/ssh-identity`, the "SSH identity" dialog in the admin header) - and
with the profile's credential otherwise, so nobody without a key is locked out. Administrators
only may keep one today (the route decides; the store does not care), the key is typed once
and never returned, a save or a removal is an `ssh_identity` audit line without the key, and
the tunnel's log line names the SSH user it opened as. The same rule holds on a worker: the
job carries the person, the worker reads their identity.

### 4.10 Executions from a bot — done

A Slack bot (or any program) asks for a statement to run on a datasource for a person, and
the request lands in the same queue reviewers already watch. Pieces, in the order they were
built: **service tokens** (`src/lib/service-tokens/`, `Security → Service tokens`,
`/api/admin/service-tokens`): a Bearer `dbp_…` whose SHA-256 is stored under the reserved
owner `shared:service-tokens`, with a role, groups, an optional datasource allowlist and a
`requireApproval` flag; the audit actor is `svc:<name>`, revocation keeps the row.
**The queue** (`src/lib/executions/`, `POST /api/v1/executions`,
`GET /api/v1/executions/[id]`): a request `{ datasourceId, statement, onBehalfOf, reply? }`
is an `approval_requests` record of `kind: "execution"` carrying the person as `subject`;
policy decides at submission — a read on a datasource without `writeApproval`, from a token
without `requireApproval`, runs at once (200) — otherwise it waits (202) on
`/admin/approvals`, where **approving runs that exact statement on the server** instead of
opening a window (the requester is absent; a fixed text is safer than a period), and the
bounded, masked outcome is stored on the record for the bot to read back. The audit line is
the ordinary `query_execution` with the token as actor, the person as `subject` and the
reviewer when there was one. **A script is judged and run statement by statement (0.11.0):**
every gate used to classify a text by its leading statement, so `SELECT 1; DELETE FROM t`
read as a read and the DELETE ran past the read-only rule, the approval, the ticket and the
freeze window; and the pg driver answers a script with an array of results the outcome could
not read, failing the run after it had committed. `statement` is now split under the engine's
grammar before any gate, and the read rule, the guardrails, the ticket rule, the freeze
window and the object rules read **every** statement: a guardrail on any of them holds the
whole request, before anything runs. `readsOnly` (`src/lib/access.ts`) is what a caller asks
instead of `isReadStatement` when the question is "does this only read", and the MCP
`run_query` asks it too. Transaction control in the body is refused whole with 400: each
statement takes its own pooled connection, so a `BEGIN` would open a transaction the `COMMIT`
never closes. The statements then run in order and **stop at the first error, with no
transaction around them** — what already ran stays — and the outcome carries `statements[]`
and `executedCount` beside the summed `rowCount`. 0.10.2 refused a multi-statement body with
400 while this was being written. **The Slack notifier** (`src/lib/notify/slack.ts`,
`SLACK_BOT_TOKEN`, `SLACK_APPROVALS_CHANNEL`, `APP_URL`): best effort, a pending request is
announced to the reviewers' channel with a link to the page, and the outcome is posted into
the thread the request named, with ten rows at most; the full result stays behind login.
Slack buttons on the announcement are §4.24; the signed callback for bots outside Slack is
§4.25. Not done: expiry of stored outcomes.

### 4.11 → 4.20 The SRE/DevOps sequence (agreed 2026-09-14)

What an SRE team asks of a tool that sits in front of production, in the order it will be
built. Each lands as its own section when done.

- **4.11 `/metrics` — done.** `GET /api/metrics` ([`src/lib/metrics/registry.ts`](../src/lib/metrics/registry.ts)):
  a registry written by hand on `globalThis` (five series need no client library, and a
  module-level Map would be one registry per Next.js entry), fed from the two places every
  activity passes through - `emitAuditEvent` (`dbportal_audit_events_total` by event,
  action, outcome) and `auditExecution` (`dbportal_execution_duration_seconds` by route
  and datasource) - plus gauges computed at scrape time: pending approvals and the age of
  the oldest, cached providers, build info, uptime. Behind `METRICS_TOKEN` as a Bearer,
  which the middleware lets through on shape and the route verifies in constant time;
  unset, the endpoint is a 404. Labels are closed values and datasource names, never a
  person, a statement or an address.
- **4.12 Audit export to a SIEM — done.** [`src/lib/audit-export/elastic.ts`](../src/lib/audit-export/elastic.ts):
  with `AUDIT_ELASTIC_URL` (and an `AUDIT_ELASTIC_API_KEY`), every audit line - the same
  line stdout gets, `toAuditLine` - is queued and shipped to Elasticsearch through the
  Bulk API as NDJSON, `create` with the event's own id so a retry cannot duplicate,
  in batches of `AUDIT_ELASTIC_BATCH` or after `AUDIT_ELASTIC_FLUSH_MS`, retried three
  times with backoff and then dropped with one warning and a counter
  (`dbportal_audit_export_total{sink,outcome}`); the queue is bounded at ten thousand
  lines. Never a blocked request: an index that is down must not take the portal down.
  Retention: `AUDIT_RETENTION_DAYS` prunes `audit_events` in the server store, swept at
  most once an hour after an append (`pruneAuditEvents` on both providers). Wired in
  `src/lib/audit-persistence.ts`, one sink composed of the store and the exporter.
- **4.13 Readiness and liveness — done.** `GET /api/health/live` answers whenever the
  process does; `GET /api/health/ready` asks the server store (`isHealthy`) and Vault
  (`sys/health`, standby accepted, two-second timeout - [`src/lib/vault/health.ts`](../src/lib/vault/health.ts)),
  each only when configured, and is 503 while either fails, so a rollout keeps the old pod
  until the new one can serve and an outage of the store is not turned into a crash loop.
  Both are public paths like every probe; the body names outcomes, never addresses. The
  chart's probes point at them; `/api/db/health` stays as the older unconditional answer.
- **4.14 Backup and restore — done.** [`src/lib/backups/store.ts`](../src/lib/backups/store.ts),
  `GET/POST /api/admin/backups`, `POST /api/admin/backups/restore`, the Backups panel on
  the Operations page. The portal's own store is managed (GCP) and backed up there; this
  is about the *datasources*, PostgreSQL first: `pg_dump -Fc` into `BACKUP_DIR` (a
  directory per datasource, names generated and validated so a request cannot leave it),
  through the datasource's SSH profile when it has one, the password in the tool's
  environment and never an argument, stderr in the server log and never the answer. With
  `BACKUP_GCS_BUCKET` every backup is also copied to the bucket through the JSON API with
  Workload Identity's token (or `GOOGLE_OAUTH_ACCESS_TOKEN`) - the production shape.
  `pg_restore --clean` is offered only where the datasource is not production, whatever
  the caller's role. Audited as `backup` created/uploaded/restored. The image installs
  `postgresql-client`; a server without it says so and takes none.
- **4.15 Guardrails per statement — done.** [`src/lib/guardrails.ts`](../src/lib/guardrails.ts):
  **any `DELETE`**, an `UPDATE` without `WHERE`, a `DROP`, a `TRUNCATE`, or a change to who may
  do what (`GRANT`/`REVOKE`, `CREATE`/`ALTER` of a `ROLE`/`USER`/`GROUP`, `ALTER DEFAULT
  PRIVILEGES`, `RENAME USER`, `SET PASSWORD`) - read from the
  statement's code with comments and string literals blanked - is held for a reviewer on
  every datasource, whoever asks and whether or not the datasource requires approval
  for writes; the request records which guardrail (`guardrail` on the approval record,
  shown on the reviewer's page and in the studio's waiting state), and the refusal is
  audited as `guardrail`. The bot queue applies the same rule. A datasource opts out with
  `guardrails: false`, in the seed file or with the sheet's "Dangerous statements need
  approval" checkbox. The sheet sends the opt-out back on every save: the PUT replaces the
  record, and before it did, any edit silently turned the guardrails back on. The
  privilege shape is here because it neither reads nor writes a
  row: the write rule never saw it and the four row shapes did not type it, so it reached
  the engine having passed no gate at all. **Every `DELETE` waits (0.11.2)** because the
  `WHERE` test asks only whether the word is present, and a predicate that is always true
  satisfies it: `DELETE FROM department WHERE 1=1` ran against a real Postgres with no
  reviewer and left 0 of 3 rows. Chasing `1=1`, `true`, `'a'='a'` and whatever is written
  next is a race; holding every `DELETE` is not. The two are told apart on the record:
  `delete_without_where` and `delete`. **For `UPDATE` the spellings that are always true
  are read instead (0.11.2):** `UPDATE t SET c = 1 WHERE 1=1` rewrote every row in the same
  measurement, but holding every `UPDATE` would queue the ordinary single-row edit this
  route exists to serve, so a `WHERE` that is true of every row by construction - `1=1`,
  `true`, `1`, `x = x`, a string compared to itself, or any of those as a top-level `OR`
  branch - is held as `update_always_true`; two blanked strings compare equal whether they
  were, erring toward a minute of review over a rewritten table. It is a list, and a list
  can be outrun (`WHERE id > 0`): the general `UPDATE` case stays open, deliberately. Not
  done: that general half, and the automatic `EXPLAIN` before a write - a reviewer sees the
  text, not the plan.
- **4.16 Limits per datasource — done.** `limits: { maxRows, queryTimeoutMs, maxConcurrent }`
  on the datasource (seed file, or the editor: the timeout it already had, plus two
  fields), applied on the server ([`src/lib/limits.ts`](../src/lib/limits.ts)) before the
  provider is asked: a client may ask for fewer rows, never more, and "unlimited" is
  bounded by the cap; the timeout becomes the connection's `queryTimeout`, the field the
  provider factory reads; the concurrency gate counts a person's running statements per
  datasource in the process and answers 429 (`CONCURRENCY_LIMIT`) to the one over the
  limit rather than queueing it - a person can cancel their own earlier statements, and a
  queue that grows quietly is what the limit exists to prevent. Applied on the query,
  multi-query (the script counts as one) and transaction routes and on the bot's run. The
  gate is per instance: two instances behind a balancer bound twice the number.
- **4.17 Freeze windows — done.** [`src/lib/freezes/store.ts`](../src/lib/freezes/store.ts),
  `freezeWindows:` in the seed file or Security → Freeze windows (`/api/admin/freezes`,
  stored under `shared:freezes`): between two instants no statement that writes runs on
  the datasources named - or on any when none is named - whoever asks, approval or not;
  the refusal names the window's end and reason and is audited as `freeze_window`. The
  bot queue refuses a write at submission and fails one approved into a window. Ended
  early by deleting. The check is a comparison of instants on every write from a cached
  list; no scheduler. Reads are never frozen.
- **4.18 Ticket on every execution — done.** A tab in the studio has a ticket box in its
  toolbar (the value lives on the tab and travels with every run of it); the query,
  multi-query and transaction routes and the bot API read `ticket` (trimmed, 120
  characters), and the `query_execution` line carries it as `ticket`, so the trail says
  not only who and what but which change asked. A datasource with `requireTicket: true`
  (seed file or editor) refuses a write that names none - audited as `ticket_required` -
  and a request that waits for a reviewer carries the ticket for them to see.
- **4.19 Named roles — done.** A role declared once - `namedRoles:` in the seed file, or
  the Security page's Roles tab, stored under the reserved owner `shared:roles` - with an
  id, a name and who is in it: a portal role, a `group:<name>` from the identity provider,
  or one person as `user:<username>`; never another role, so one lookup and no cycles.
  Every datasource list (`roles`, `writeRoles`, `approverRoles`) refers to it as
  `role:<id>`, which is one more principal on the session
  ([`src/lib/roles/store.ts`](../src/lib/roles/store.ts)). Resolved when the session is
  read (`getSession`, the Bearer guard, the token behind a queued run) from a list cached
  five seconds - never in the JWT, so a change applies on the next request; a list that
  cannot be read grants nothing and is logged. A reviewer who does not administer reaches
  the requests at `/approvals`, the admin's Approvals section in the studio's shell, linked
  from the user menu for everyone; the server lists only what the session may review.
- **4.20 Runbooks — done.** One statement declared once for one datasource - `runbooks:`
  in the seed file, or the Operations page's Runbooks panel, stored under `shared:runbooks`
  - with the values it asks for named as `{{name}}` and typed (`string`, `number`,
  `boolean`, optional, default). The studio's Runbooks tab lists those of the open
  datasource; a form asks for the values; `POST /api/runbooks/[id]/prepare` binds them
  into the engine's own positional placeholders ([`src/lib/runbooks/store.ts`](../src/lib/runbooks/store.ts),
  over `positionalPlaceholder`), and the statement runs through the ordinary query route
  with the values in `params` - never as statement text - and `runbook` on the audit line.
  A runbook grants nothing: whoever runs it needs the same rights as by hand, and the
  write gate, guardrails, limits and freeze windows apply as to any statement. An engine
  without bound parameters refuses a runbook that has any. The embeddable workspace, which
  hands only statement text to its host, does not offer the tab.
- **4.21 Large and elaborate scripts — done.** Verified with a real `UPDATE … WHERE id IN
  (…)` of two thousand ids and a three-hundred-statement script on PostgreSQL: both run as
  they would by hand (11 kB and 2 000 rows in 18 ms; 17 kB and 300 statements in 420 ms),
  the script statement by statement with one audit line each and a stop at the first
  error. Every reader that judges a statement before it runs - the
  splitter, the read-only gate, the guardrails, the classifier - is a linear scan, and
  [`tests/unit/sql/large-statements.test.ts`](../tests/unit/sql/large-statements.test.ts)
  keeps them so on twenty thousand ids and two thousand statements. What changed: a bound
  of one mebibyte of statement text per request (413 above it,
  [`src/lib/api/statement-size.ts`](../src/lib/api/statement-size.ts)); the bot API and the
  approval record take 32 000 characters instead of 4 000, the reviewer's page folds a
  statement past 600 and the Slack announcement excerpts one past 2 500; and one real
  defect closed - `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` written as statements are
  refused on the plain routes ([`src/lib/sql/transaction-control.ts`](../src/lib/sql/transaction-control.ts)),
  because each statement there takes its own pooled connection, so a BEGIN opened a
  transaction that the COMMIT on another connection never closed and the next person
  inherited. A script that must be one transaction uses the studio's transaction mode,
  which keeps one connection. Known and kept: the audit line's statement is bounded to
  32 000 characters like the bot's, the datasource's `queryTimeout` (60 s by default) bounds each statement, and
  a script is not streamed - its results return together when the last statement ends.
- **4.22 Result export by rule — done.** A datasource's `exportRoles` (seed file or editor,
  the principal vocabulary of §4.4 and §4.19) says who may take a result out as a file;
  absent, everyone who can open it may - except on production, where nothing leaves until
  somebody is named (`canExport` in [`src/lib/access.ts`](../src/lib/access.ts), reported
  per session by the managed listing so the Export button says so). The tab's file is built
  by the server (`POST /api/db/export`): the statement runs again there, reads only, on a
  read-only pool, bounded by the datasource's row cap or 100 000 rows, the rows leave masked
  as the grid gets them (a reveal is asked for and audited as one), the file is written by
  the same writers the browser used to run, and the trail carries the execution (`action:
  export`) and a `data_export` line - who, which datasource, which form, and `rows`, a number
  on the line like `duration_ms`. A
  run's artifact, which has no statement of its own, is still written in the browser and
  told to `POST /api/audit/export`, behind the same rule. The clipboard copy of a grid is
  not an export and is not audited.
- **4.23 Seed of a staging datasource from its schema — done (first mode).** Asked
  2026-09-14: a staging or development datasource filled with generated rows shaped by the
  schema, so behaviour can be tried without production's data. Admin only, PostgreSQL
  only, never production, never inside a freeze window. The Operations page's panel reads
  the schema (`POST /api/admin/seed-data/plan`, from `information_schema` and `pg_enum`:
  columns as the engine types them, what it fills itself, single-column keys, foreign keys,
  enum labels) into a plan - the tables in dependency order, a reference to the table itself
  or a nullable reference that closes a cycle left null, a cycle of required references
  refused - with a row count per table to edit; `POST /api/admin/seed-data/run` reads the
  catalog again, bounds the counts (a million per table at most), and starts the job in
  this process ([`src/lib/seed-data/`](../src/lib/seed-data/)): batches of up to 500 bound
  rows per INSERT, the keys the engine returns kept as the pool the next table's foreign
  keys draw from, the columns the engine fills better left to it (identity, serial, a call
  default such as `now()`; a constant default is still generated, or every row would carry
  it), a value per column typed as the column is and named as its name suggests
  (email, name, city, phone, status …), unique where the column is, null now and then where
  allowed; `truncate: true` empties the tables first. Progress per table by id
  (`GET /api/admin/seed-data/[id]`); a table that fails keeps its error and the rest go on.
  Audited as `data_seed` (started, finished or failed, with the row count). The second mode
  and the ratios are §4.31. **MySQL since 0.7.0 (asked 2026-09-18):** the same plan, panel
  and job, with the engine picked off the datasource (`src/lib/seed-data/engine.ts`) and
  MySQL's own catalog and statements in [`src/lib/seed-data/mysql.ts`](../src/lib/seed-data/mysql.ts).
  The schema is the datasource's database unless named; the catalog comes from
  `information_schema` (COLUMNS, TABLE_CONSTRAINTS, KEY_COLUMN_USAGE), MySQL's types
  mapped onto the generators' vocabulary (`tinyint(1)` and `bit(1)` as booleans, DATETIME
  and TIMESTAMP as a Date because the driver spells it the way the server reads it, ENUM
  and SET labels parsed off `COLUMN_TYPE`, `AUTO_INCREMENT` as the identity, a
  `DEFAULT_GENERATED` expression or `CURRENT_TIMESTAMP` as engine-filled, a `VIRTUAL` or
  `STORED` generated column never written nor copied). What MySQL has no spelling for is
  done another way: no `RETURNING`, so a batch's numbered keys are read back as the last
  rows by that column and a referenced column the engine would fill with an expression is
  generated instead; no `TRUNCATE ... CASCADE` and no session variable a pooled runner can
  pin, so the tables are emptied with `DELETE` children first and `ALTER TABLE ...
  AUTO_INCREMENT = 1`; `?` binds, and a copied sample filters on an `IN` list of at most a
  thousand sampled parents because the driver's prepared statements take no array for one
  placeholder. A sample is copied from a datasource of the same engine only. Not verified
  against a live MySQL yet.
- **4.24 Slack buttons — done.** With `SLACK_SIGNING_SECRET` set, the announcement of a
  pending execution carries Approve and Reject. Slack posts the press to
  `POST /api/slack/interactions`, whose credential is the request signature (`v0=` HMAC over
  timestamp and raw body, five-minute window, constant-time compare,
  [`src/lib/notify/slack-signature.ts`](../src/lib/notify/slack-signature.ts)); the proxy
  lets the path through only with the signature header, and a request that fails to verify
  is a 401 audited as `invalid_signature`, metered. The person who pressed is the reviewer
  as `slack:<user id>`; whether they may review is the datasource's `approverRoles` through
  a named role (§4.19) whose members include `user:slack:<id>`, and the person a request
  was made for cannot decide it. The decision is the page's own `decideApproval`, so the
  four-eyes rule and the `approval_decision` line are the same; the execution is settled
  and the announcement rewritten without its buttons through Slack's `response_url` (only
  Slack's own hooks host). Anything but the two buttons is acknowledged and ignored.
- **4.25 Signed callback — done.** A bot outside Slack names `callback: { url }` with its
  request and is told the outcome instead of polling: when the request is decided or has
  run, the record's outcome (what `GET /api/v1/executions/[id]` shows, never the statement
  or the URL) is POSTed there as JSON with `X-Dbportal-Signature` (`v1=` HMAC-SHA256 of
  `<timestamp>.<body>` under `CALLBACK_SIGNING_SECRET`), `X-Dbportal-Timestamp`,
  `X-Dbportal-Event` (`execution.done|failed|rejected`) and `X-Dbportal-Delivery`
  (`<id>:<attempt>`) ([`src/lib/notify/callback.ts`](../src/lib/notify/callback.ts)). A URL
  is a request this server makes on the token's word, so it must be HTTPS, bare of
  credentials, and on a host in `CALLBACK_ALLOWED_HOSTS`; no list, no callbacks, refused at
  submission with the reason. Three attempts (at once, 2 s, 10 s) on a network failure or a
  5xx, none after a 4xx, ten seconds each, one warning when all fail; nothing here fails
  the request, and the Slack thread is told as before.
- **4.26 Short sessions, renewed in use — done.** A session lives `SESSION_TTL_MINUTES`
  (120 by default, 5 to 1440) without being used, not a day: the token's `exp` and the
  cookie's `Max-Age` are that. The proxy, which verifies the token on every request, renews
  one in the second half of its life - a fresh token with the same identity and the same
  `auth_time`, the instant of the login, set as a cookie on the response with the same
  attributes `login()` uses ([`src/lib/config/session.ts`](../src/lib/config/session.ts))
  - up to `SESSION_MAX_HOURS` (12 by default, 1 to 168) after that login; past the bound
  it runs out and the person signs in again. A stolen token is therefore good for two
  hours of silence, not a day, and never past the bound. Not done: revocation before
  expiry (a denylist would need the store on every request); the short lifetime is the
  answer for now.

### 4.27 → the next sequence (agreed 2026-09-14, in this order)

- **4.27 Durable audit, paged and filtered — done.** The stdout line stays the record and
  the store keeps the events under `AUDIT_RETENTION_DAYS` (§4.12); what changed is the
  read. `GET /api/admin/audit` takes one question ([`src/lib/audit-query.ts`](../src/lib/audit-query.ts)):
  type, actor, datasource, result, a period, and a page (`limit` ≤ 500, `offset`), answered
  by the store with bound WHERE clauses (expression indexes on the actor and the datasource
  inside the JSON, `(type, ts)` on the columns) and by the ring, when there is no store,
  with the same predicate; the answer says how many the filters match. The admin page's
  Operations and Queries tabs carry the filters and a pager over the store's answer, so a
  week of a fleet is read a page at a time; the Stats tab keeps a bounded window of the
  newest executions.
- **4.28 Two reviewers, and requests that expire — done.** A datasource may ask for two
  distinct reviewers (`approvalsRequired: 2`, seed file or the editor's "Two reviewers"):
  the first approval is kept on the request (`approvals: [{ reviewer, at }]`, audited as
  `approve 1 of 2`) and it stays pending for a second, different reviewer; a rejection by
  either ends it; the same reviewer cannot approve twice. A bot's execution runs only on
  the final approval, and a Slack press that is the first of two is told so while the
  buttons stay. A pending request older than `APPROVAL_TTL_HOURS` (24 by default, 1 to
  720) is `expired` - settled on every read (the page, the tab's poll, the bot, the gate),
  written back and audited as `approval_decision` / `expired` by `system`, so nothing
  schedules it; the studio says so and running again asks again.
- **4.29 Alerts — done (asked 2026-09-14).** In the shape of Redash's. A person declares an
  alert on `/alerts`: a read on a datasource they may open, how often it runs (1 min to a
  week), a condition on the value it returns - the named column of the first row, else the
  first column: `>`, `>=`, `<`, `<=`, `==`, `!=` (numeric when both sides are numbers, text
  otherwise), `changed` since the last run, any row / no row - the channels it fires to, and a
  cooldown. **Channels** are declared beside the alerts (`/alerts` → Channels) by anyone
  signed in, under Security → Channels by an administrator, or in the seed file
  (`channels:`): a Slack channel the existing bot posts to - **picked by name** from the list
  the bot can see (`GET /api/channels/slack`, `conversations.list`, scopes `channels:read`
  and `groups:read`, kept five minutes; the channel keeps the id) - a generic webhook (JSON,
  signed with `CALLBACK_SIGNING_SECRET` when set, headers as §4.25), a Grafana OnCall
  formatted webhook, a Rootly alert source; each can be sent a test message. A URL a person
  supplies is a request this server makes on their word, so for anyone but an administrator
  a webhook host must be on `CALLBACK_ALLOWED_HOSTS`, as a bot's callback must. Anyone may
  pick any channel; one is deleted by whoever declared it or by an administrator. The alert
  editor and the user's list see a channel's id, name, kind and who declared it, never its
  target. **Runs**: one in-process
  scheduler (`src/lib/alerts/scheduler.ts`, started at boot, `ALERTS_TICK_MS` default 30 s,
  off with `ALERTS_ENABLED=false` and off by default in the agent role of §4.30) runs the due
  alerts one after the other; "Run now" runs one on demand. The run has no session, so the
  alert keeps its **owner's principal snapshot** (role, groups, named roles) from when it was
  saved and opens the datasource with those - the access rule, read-only pool, the
  datasource's limits, at most 100 rows - and the read is the ordinary `query_execution`,
  action `alert`, under the owner. State moves ok → firing (fires, audited `alert fired`),
  firing → firing (fires again once the cooldown has passed), firing → ok (resolves, audited
  `alert resolved`); a read that fails - a statement that writes, an owner who lost access,
  an engine error - lands in `error` with the closed audit reason and pages nobody. A
  delivery the receiver refused is an `alert delivery_failed` line. An administrator sees
  every alert; everyone else their own. Not built: alerts on a value across runs (rate of
  change), quiet hours, per-channel severity - each a small addition to the record.
- **4.30 An MCP surface for troubleshooting agents, run apart — done (asked 2026-09-14).**
  `POST /api/mcp` ([`src/lib/mcp/server.ts`](../src/lib/mcp/server.ts)): JSON-RPC 2.0 over
  one POST per message - the Streamable HTTP transport without sessions or streams, so
  nothing is held between two calls - with a service token (§4.10) as the Bearer. Three
  tools: `list_datasources` (the ones the token may open), `describe_schema` (containers,
  then the objects of a kind with columns, indexes and foreign keys, through the object
  model of #789) and `run_query`, which runs a statement that READS through the bot's own
  path - the token's datasource list, the access rule, guardrails, limits, masking, a
  bounded result, the `query_execution` line with the token as actor and the person named
  in `onBehalfOf` (the token itself otherwise); a write is refused whatever the token's
  role, and a token with `requireApproval` sees its read queued. **Run apart**:
  `DBPORTAL_ROLE=agent` ([`src/lib/config/role.ts`](../src/lib/config/role.ts), chart value
  `role: agent`) turns the same image into a deployment that answers only `/api/v1/*`,
  `/api/mcp`, the probes and the metrics scrape - every page, session route and admin route
  is a 404 in the proxy, before any other branch; it seeds no sample, prints no banner and
  runs no alert scheduler. It reads the same storage backend (tokens, datasources, the
  approval queue) but nothing a browser would use reaches it, so a compromise of the agent
  runtime reaches what its tokens reach and no more. Run it as its own release, in its own
  network policy. Not built: read-only database credentials of its own for the agent role
  (today the datasource's credential is the same in both roles; the pool is opened read-only
  where the rule says so), and the seed and backup jobs as a worker role.
- **4.31 Seed mode 2 — done (asked 2026-09-14).** The seed panel's second mode
  ([`src/lib/seed-data/copy.ts`](../src/lib/seed-data/copy.ts)): a masked sample of another
  PostgreSQL datasource - production included, that is the point - copied into the
  non-production target, `mode: "copy"` with `sourceDatasourceId` on `POST
  /api/admin/seed-data/run`. The source is opened read-only as the session (its access rule
  applies); each table is sampled at random, bounded by its count, and where it points at a
  table already sampled, only rows that point at the sampled rows, so every foreign key finds
  its parent; the rows are masked by the server's masking rules whatever the role - a copy
  into staging is exactly what masking is for - and inserted with the source's own keys
  (`OVERRIDING SYSTEM VALUE` for an identity), the sequences moved past them; a reference
  cut to order the tables is left null. Every sample read is a `query_execution` line on the
  source (action `seed_copy`, with the row count). **Ratios**: a child table may take rows
  per parent row (`ratios: { table: n }`, 1..1000) instead of its count, in either mode -
  the parent's rows as they landed in the pools, times n, capped like a count. A masked
  value that no longer fits its column (a masked number) fails that table, which keeps its
  error like any other. The portal's own store tables (`user_storage`,
  `audit_events`, `approval_requests`) are never part of a plan, in either mode: a datasource
  may point at the database that hosts the store, and a plan that listed them would fill or
  empty the store itself (measured on a local install while checking this mode).
- **4.32 Alerts on the trail — done (asked 2026-09-14).** The first consumer of §4.29's
  channels: an observer on the audit channel ([`src/lib/trail-alerts/observer.ts`](../src/lib/trail-alerts/observer.ts),
  registered at boot like persistence and held on globalThis for the same reason) passes
  every event through four rules - a guardrail fired (the write gate's denial with that
  reason), a large export left production (`data_export` of at least `exportRowsThreshold`
  rows from a datasource filed under production, the environment read off the seed file and
  the store), a backup failed, a seed run failed - and delivers a tripped rule to the
  channels an administrator ticked under Security → Channels ("Alerts on the trail",
  `GET/PUT /api/admin/trail-alerts`), once per rule and datasource every five minutes at
  most. The message names the person and what happened, never a statement. A delivery the
  receiver refused is an `alert delivery_failed` line, and the observer's own lines trip
  nothing. Nothing fires until a channel is ticked.
- **4.33 Release hardening — done.** The image workflow attaches an SBOM and a
  `mode=max` provenance statement to every push as OCI attestations (`sbom: true`,
  `provenance: mode=max` on the build step) and signs each pushed tag by digest with
  cosign, keyless - the workflow's GitHub OIDC identity is the signer, so there is no key
  to keep. `SECURITY.md` carries the disclosure policy (private reporting through GitHub,
  72-hour acknowledgement, the latest release only) and the verification recipe: the
  `cosign verify` identity pinned to this repository's `docker.yml` on `main` or a `v*` tag,
  and `imagetools inspect` for the SBOM and the provenance.
- **4.34 Integration tests on a real PostgreSQL in CI — done.**
  [`tests/integration/routes/postgres-routes.test.ts`](../tests/integration/routes/postgres-routes.test.ts)
  drives the route handlers themselves - the seed plan, a generated seed, a masked copy
  with a ratio (§4.23, §4.31), a runbook prepared and run (§4.20), an export (§4.22) -
  against a PostgreSQL service container (`integration-postgres` job in `ci.yml`,
  `bun run test:integration:postgres`, `DBPORTAL_IT_PG_URL`), with two databases it
  creates itself and a seed file it writes itself; without the URL the file skips, so a
  local core run needs no database. Other engines stay verified by their provider tests
  over a mocked driver; a service container per engine is the same recipe when one is
  worth its minutes.
- **4.36 Environments as a list — done (asked 2026-09-14).** The five environments were
  words in code; they are a list now: the built-ins, the seed file's `environments:`, and
  what an administrator declares under Security → Environments, merged by id (a later
  source relabels or recolours, never removes) and ordered
  ([`src/lib/environments/store.ts`](../src/lib/environments/store.ts)). `GET
  /api/environments` serves the list to every listing (the sidebar's groups, the
  datasources page's tabs, the overview's badges, the connection sheet's selector) through
  one hook with the built-ins as the answer until the server's arrives. `production` keeps
  its rules (exports closed, no seed, no restore) and cannot be deleted; a stored
  environment can be deleted when no stored datasource uses it; a datasource declared
  here must name an environment on the list. A datasource under an id the list lacks is
  listed under its own name.
- **4.37 Pick, don't type — done (asked 2026-09-14).** The datasource sheet is two tabs,
  Connection and Security, and every list of principals on the Security tab - who may
  also open (groups, named roles), who reviews, who may export - and a named role's
  members are picked from what the deployment already knows (`GET /api/admin/principals`
  gathers the built-ins, every named role and its members, every list of every datasource
  from the seed file and the store, every token's groups) or typed once in the kind's own
  shape ([`src/components/admin/PrincipalPicker.tsx`](../src/components/admin/PrincipalPicker.tsx)).
  Not a directory: a group nobody has named yet is typed the first time and picked after.
- **4.38 Operations in four tabs — done (asked 2026-09-14).** The Operations page stacked
  backups, seeding, runbooks and the maintenance body in one scroll. It is now one datasource
  selector over four tabs - Global operations (the maintenance body: whole-database work,
  tables, sessions, the session's log), Runbooks (§4.20), Seed from schemas (§4.23, with a
  note where the datasource is not a non-production PostgreSQL) and Backups (§4.14).
- **4.39 Vault secret picker — done (asked 2026-09-14).** The datasource sheet has a
  "From Vault" button: an administrator walks the KV v2 mount `VAULT_KV_MOUNT` names
  (default `secret`) through `GET /api/admin/vault/kv?path=`, picks a secret, and the
  sheet is filled from it (`?secret=`): host, port, user and database as values, read off
  the keys' names; the password (and a connection string) as a `vault:kv:<mount>/<path>#<key>`
  reference the server resolves when the datasource is opened (§4.5) - the credential never
  reaches the browser or the store. Reading a secret's shape is audited as `vault_secret`;
  what Vault answered stays in the server log (the client sees a 502). Not a Vault UI: a
  secret whose keys carry other names fills nothing and the sheet says which keys it saw.
- **4.35 Operator guide — done.** [`docs/OPERATOR_GUIDE.md`](OPERATOR_GUIDE.md): the
  order of the steps from an empty cluster to a team using the portal - the three decisions
  before installing (the store, sign-in, where credentials live), the install and the image
  verification, the first datasource through the two-tab sheet, who is who (named roles,
  tokens, approvals), the production guardrails, the Operations page, alerts and channels,
  the trail, the agent role run apart, and day two - each step pointing at the page with the
  detail. Screenshots of the newer pages (the datasource sheet, alerts, channels) sit in
  `docs/screenshots/`.
- **4.40 A job queue and a worker role — done in six steps (asked 2026-09-14).** Everything
  ran in the studio's process with the studio's credentials; the way out is a queue and a
  process that consumes it. The queue is one table in the server store (`jobs`:
  [`src/lib/storage/types.ts`](../src/lib/storage/types.ts), both providers): a worker
  claims a job atomically (`FOR UPDATE SKIP LOCKED` on PostgreSQL, one writer at a time on
  SQLite), leases it while it runs and renews the lease from a heartbeat; a lease that
  expires puts the job back until its attempts run out, then marks it lost; a handler that
  throws puts it back with a backoff, then failed. Both ends are audited as `job`.
  [`src/lib/jobs/worker.ts`](../src/lib/jobs/worker.ts) is the loop - one per process, the
  kinds it has handlers for, up to `JOBS_CONCURRENCY` at a time - and
  [`src/lib/jobs/queue.ts`](../src/lib/jobs/queue.ts) the front door. Who runs the loop: the
  `worker` role (`DBPORTAL_ROLE=worker`, chart `role: worker`: only the probes and the
  scrape, no page, no session, no scheduler) always; the studio too by default
  (`JOBS_WORKER=auto`), so a single-instance install still executes what it enqueues; the
  agent never. `/api/metrics` exposes `dbportal_jobs_queued` and `dbportal_jobs_running`,
  which is what an autoscaler of workers reads. This step ships the queue, the loop, the
  role and one kind, `ping`, that an administrator enqueues (`POST /api/admin/jobs/ping`)
  and reads back (`GET /api/admin/jobs`) to prove a worker is there.
  **Second step (same day): executions and alerts through the queue.** A bot's request
  approved by policy, and one a reviewer approved, are handed to the queue (`execution`,
  one attempt: a statement whose worker died mid-run is marked `lost` on the record, never
  run a second time) and run as the token that queued it, resolved at run time; the studio
  no longer executes them. `POST /api/v1/executions` answers 202 until the outcome is on
  the record (a reviewer, or a worker, still to come); the MCP's `run_query` waits up to
  twenty seconds for the worker and otherwise hands back the id to poll. The alert
  scheduler hands each due alert to the queue (`alert`) and marks it scheduled, so a
  queued run is not handed over twice; "Run now" enqueues and waits up to fifteen seconds,
  else answers 202 and the list shows the outcome on its next refresh.
  **Third step: seeds through the queue.** `POST /api/admin/seed-data/run` validates as
  before - the catalog read, the counts and ratios bounded, the source resolved - and hands
  the seed to the queue (`seed`, one attempt, one at a time per datasource) with the
  session's principals in the payload; it answers 202 with the run in its queued shape,
  under the job's id. The worker resolves the datasources as the person would, reads the
  catalog again and runs, writing the run on the job after every table
  ([`src/lib/seed-data/job.ts`](../src/lib/seed-data/job.ts)); `GET /api/admin/seed-data/[id]`
  reads the job back as the run - the worker's snapshot, the queued shape, or what a lost or
  failed job leaves, every table marked.
  **Fourth step: exports through the queue.** `POST /api/db/export` checks the rule and
  that the statement reads, hands the export to the queue (`export`, one attempt) with the
  session's principals, and waits up to thirty seconds for the file; a worker runs the
  read again on a read-only pool, masks, writes the file under `EXPORT_DIR` (default
  `data/exports`) by the job's id - a shared volume when workers run apart - and removes
  files past `EXPORT_RETENTION_HOURS` (default 24); the route streams the file, or answers
  202 with the job id past the wait, and `GET /api/db/export/[jobId]` serves it to its
  requester (or an administrator) once it is there; the studio polls that and downloads
  ([`src/lib/export/job.ts`](../src/lib/export/job.ts), [`request.ts`](../src/lib/export/request.ts)).
  **Fifth step: backups through the queue.** `POST /api/admin/backups` and
  `/restore` check what needs no tool - the engine, the tool on this image, restore never
  on production, the file's name and that it is there - refuse a second job while one is
  open on the datasource (409), hand the rest to the queue (`backup`, one attempt) with the
  session's principals, and wait up to twenty seconds; past the wait they answer 202 with
  the job, `GET /api/admin/backups/[jobId]` reads it back, and the panel polls it - also a
  job it finds open on load, so a backup asked from one tab or one replica is followed from
  another ([`src/lib/backups/job.ts`](../src/lib/backups/job.ts)). The worker resolves the
  datasource as the administrator would and runs the tool where it is; `BACKUP_DIR` is
  therefore shared storage when workers run apart from the studio, or the bucket is the
  place a backup is read from.
  **Sixth step: the workers scaled on the queue.** The chart's `keda` block renders a KEDA
  `ScaledObject` for a `role: worker` release: a Prometheus trigger on
  `dbportal_jobs_queued`, `queuedPerReplica` queued jobs per worker, the Deployment's
  `replicas` line left out so the scaler owns the count; refused on another role, with the
  HPA, or with the queue outside PostgreSQL. `config.jobsWorker: "off"` writes
  `JOBS_WORKER=off` on the studio release once workers run apart. The operator guide and
  the chart README carry the recipe and the one constraint: `EXPORT_DIR` and `BACKUP_DIR`
  shared between the releases, or the bucket. Still in the studio's process: the editor's
  own queries (by design, the person waits). The topology the six steps add up to - the
  three roles, what they share, how each scales, the perimeter - is
  [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) §7.
  **Seventh step (2026-09-15): the queue watched.** A Jobs section in the admin
  ([`JobsTab.tsx`](../src/components/admin/tabs/JobsTab.tsx)): what waits and runs now, what
  settled over a window (1 h, 24 h, 7 d) by outcome and kind with the wait and the run as
  p50/p95, the workers seen, the latest jobs filtered by status, and a ping that says how
  long a worker took to answer. `GET /api/admin/jobs/stats` computes it from the latest
  records ([`src/lib/jobs/stats.ts`](../src/lib/jobs/stats.ts)), the same for both store
  providers; the worker observes `dbportal_job_wait_seconds` and `dbportal_job_run_seconds`
  for the scrape, and prunes settled jobs past `JOBS_RETENTION_DAYS` (7) once an hour, so
  the table and the statistics stay bounded.
  **Eighth step (2026-09-15): the roles in one release.** A release per role repeated the
  store, the secrets and the seed three times and rendered a Service and an Ingress a
  worker never used. The chart's pod template moved to one helper
  ([`templates/_pod.tpl`](../charts/dbportal/templates/_pod.tpl)) parameterised by role, and
  `workers.enabled` / `agentRole.enabled` render a Deployment per role beside the studio
  from it, sharing the release's ConfigMap and Secret and carrying a name label of their
  own (`dbportal-worker`, `dbportal-agent`) so no selector of the studio's matches their
  pods; the agent gets its Service, each its NetworkPolicy, KEDA targets the workers and the
  HPA keeps the studio, and the studio writes `JOBS_WORKER=off` for itself. Refused: workers
  without the queue in PostgreSQL, or on a persistent volume that is not ReadWriteMany. The
  release-per-role shape stays for whoever wants the namespaces and upgrade cycles apart.
  A default render is byte for byte what it was.

- **4.41 One leader among replicas — done (asked 2026-09-15).** Three studios must not
  hand every alert over three times, nor tell a trail alert three times. Leases in the
  store ([`src/lib/leases.ts`](../src/lib/leases.ts); a `leases` table in both providers,
  taken with one upsert whose `WHERE` decides - free, expired, or the holder's own - so the
  database arbitrates between instances that ask at the same instant). The alert scheduler
  asks for its lease on every tick, holds it for three ticks, and hands alerts over only
  while it holds it; the others tick and wait, and take over within the lease when the
  leader is gone. The trail alerts' cooldown moved from process memory to the same table
  (a fresh holder every time, so nobody passes twice inside the window). Without a server
  store there is one instance and both answer as such. Who leads is on the scrape
  (`dbportal_alert_scheduler_leader`), in `GET /api/admin/jobs/stats` (`leases`,
  `instance`, `schedulerLeader`) and on the Jobs page, so a rollout of three is checked by
  reading. Not behind a lease, on purpose: the worker's job prune and the audit retention
  sweep (idempotent deletes), and approval expiry (decided per record on read).

- **4.42 Result columns sized by their content — done (asked 2026-09-15).** The grid gave
  every column 150 px, whatever it held, and left the rest of the width empty; the resize
  handle was one pixel wide. Now a column starts as wide as the wider of its header and its
  values in a sample of 200 rows (7.2 px a character in the monospace cell, between 80 and
  500 px), and when the columns together fall short of the grid they stretch in proportion
  to fill it ([`column-sizing.ts`](../src/components/results-grid/column-sizing.ts), pure
  and tested on its numbers). A drag on the handle - an 8 px hit area with a line on hover -
  makes the widths the person's for that result; a double-click on the handle fits that
  column to its content again; a new result starts over. Nothing is persisted: a width is a
  reading aid, not a setting. A row-number column, `#`, sits at the left, sticky, numbered
  by the position in the order shown - a sort or a filter renumbers from 1 - and is no data
  column: exports, filters and sorting never see it.

- **4.43 The audit record partitioned by period — done (asked 2026-09-15).** One table,
  growing by every execution, pruned by `DELETE` and counted whole on every page of the
  admin trail. On PostgreSQL `audit_events` is now partitioned by range on `ts`, a month
  per partition by default or a week with `AUDIT_PARTITION=week`
  ([`src/lib/storage/audit-partitions.ts`](../src/lib/storage/audit-partitions.ts) for the
  periods, the provider for the DDL). The primary key is `(ts, id)`, which a partitioned
  unique index requires; `ON CONFLICT (ts, id)` keeps the append idempotent. The current
  and the next two periods' partitions exist after every boot; an `audit-partitions` job,
  enqueued once a day by the scheduler leader (a lease-backed cooldown, §4.41), keeps them
  ahead and drops the ones wholly past `AUDIT_RETENTION_DAYS`; an append whose instant no
  partition holds makes one and inserts again, so no event is lost at a boundary. The
  hourly sweep after an append keeps working and now drops partitions too. An install with
  the plain table has it renamed and attached, in one transaction and with no copy, as the
  legacy partition holding everything up to the end of the current period - its rows reach
  into it - so the new partitions begin with the next; its old rows are the only ones still
  deleted, until it can go whole. The unfiltered total on the admin page is the planner's
  estimate past a hundred thousand rows; a filtered count stays exact and, with a period,
  touches only that period's partitions. Offset paging stays: with the `ts` index it
  costs the offset alone, and a cursor would have changed the page for little. One table
  rather than one per kind: the trail is one timeline, and `(type, ts)` inside each
  partition is the split by kind. SQLite is single-instance and keeps one table. Verified
  on a real PostgreSQL in CI, the migration path included.

- **4.44 Virtual datasources — in progress (asked 2026-09-15).** Two to eight PostgreSQL
  or MySQL datasources of the same environment opened as one, so a statement joins
  `orders.public.pedidos` with `crm.crm.clientes`. The design is the artifact the team
  reviewed (an embedded DuckDB session per person that attaches every member read-only
  under the credentials that person resolves, then locks itself); the prototype measured
  first: a million rows joined with two hundred thousand across PostgreSQL and MySQL in
  170 ms with the filters pushed down, the lock refusing every attach, load, file read and
  setting change ([`docs/providers/virtual.md`](providers/virtual.md)).
  **First step: declared, resolved, explored, read.** `type: virtual` with `members` in the
  seed file and the admin API ([`src/lib/seed/types.ts`](../src/lib/seed/types.ts): the
  declaration refuses an address, a credential, an SSH profile or a write rule; the config
  refuses a member missing, virtual, of another engine or environment, or behind a
  bastion). Who may open it is whoever may open every member, on top of its own roles
  ([`connection-filter.ts`](../src/lib/seed/connection-filter.ts)); it writes for nobody
  (`writeRoles: []`) and exports only where every member allows (`memberExportRules`,
  read by the one `canExport`). `resolveConnection` resolves each member as the person,
  a closed member the same 403 it would be alone. The provider
  ([`src/lib/db/providers/virtual/index.ts`](../src/lib/db/providers/virtual/index.ts))
  extends the DuckDB one: `:memory:` with a memory ceiling, the extensions loaded from
  `DUCKDB_EXTENSION_DIR` (the image bakes `postgres` and `mysql` in), every member
  attached `READ_ONLY` under its id, then `enable_external_access = false` and
  `lock_configuration = true`. The session lives in a child process
  ([`runner.mjs`](../src/lib/db/providers/virtual/runner.mjs), JSON lines over stdio, the
  credentials on stdin): the extensions and the attaches are native code, a fault there is
  a segfault, and one was seen in the studio on the first probe of a virtual datasource
  beside the other embedded engines - in the child it ends one session, and the person is
  told the session is gone. A statement is refused before the engine when it is not a
  read, carries a DuckDB read-only word, or reaches `postgres_query` / `mysql_query`,
  `SET`, `CREATE`, `DETACH`. The members are the explorer's catalogs, the first standing in
  for the session default so first paint opens somewhere. A query on it runs where every
  editor query runs today, in the studio's process, through the same route, policy, limits,
  masking and audit. Verified on two real PostgreSQL databases in CI (a join with its
  filter pushed down, the lock, the catalogs).
  **Second step (2026-09-16): declared from the sheet.** The engine picker offers "Virtual";
  in place of an address the form lists every declared PostgreSQL and MySQL datasource of
  the chosen environment, from the seed file and the store, as a member to tick
  ([`ConnectionModal.tsx`](../src/components/ConnectionModal.tsx), `memberCandidates`), and
  the save waits for two to eight. The store applies the seed file's own rule to what is
  saved (`virtualMembersError` over the seed file's connections and the store's other
  records): a member must be declared, PostgreSQL or MySQL, of the same environment, not
  another virtual one, not behind an SSH profile. Test Connection on the draft resolves the
  members for the administrator, so a member closed to them closes the test. Still to come:
  masking by member, an audit line per member, and export, runbooks and alerts on a virtual
  datasource.
- **4.46 Files that outlive the pod without a shared volume — done (asked 2026-09-16).**
  The deployment has no ReadWriteMany storage class, and without one an export written by
  one studio or worker is not there for the studio that serves the download. The bucket the
  backups already used is the answer: `EXPORT_GCS_BUCKET` keeps an export as an object
  under `exports/<job id>` ([`src/lib/export/job.ts`](../src/lib/export/job.ts)), the job's
  result names it as `gs://…`, and `exportFileOf` serves only an object under that prefix
  of that bucket, as it served only a file under `EXPORT_DIR`; retention is the bucket's
  lifecycle rule. The client is shared ([`src/lib/gcs.ts`](../src/lib/gcs.ts): a token
  from the environment or the metadata server, an upload from a file or from memory, a
  download that is null for a missing object), and the backups' own wrapper keeps its
  errors as before. The credential, in order: `GOOGLE_OAUTH_ACCESS_TOKEN`; a service account
  key in `GOOGLE_APPLICATION_CREDENTIALS`, the file's path or the JSON itself (a cluster
  without Workload Identity, where the metadata server would hand out the node pool's
  identity), signed into an RS256 JWT with `node:crypto` and exchanged at the key's
  `token_uri` for an hour's token kept until five minutes before it expires, one exchange
  at a time; else the metadata server. Backups themselves can be switched off, `BACKUPS_ENABLED=false`, for a
  fleet whose databases the cloud backs up: the panel says so, every backup route answers
  404. Still on the local directory when a bucket is set: nothing for exports; for backups,
  the list and the restore, which read the directory - the bucket only receives a copy.
- **4.47 A PostgreSQL URL's `sslmode`, decided here — done (found 2026-09-16).** The store on
  Cloud SQL, on the documented `?sslmode=require`, failed with "unable to verify the first
  certificate": `pg` parses the URL it is given after the explicit `ssl` config and lets the
  URL win, and pg-connection-string reads `require` as "verify" (with a deprecation warning
  about adopting libpq's meaning one day). The same held for a datasource declared by
  connection string. [`src/lib/db/pg-ssl.ts`](../src/lib/db/pg-ssl.ts) splits the TLS
  parameters off the URL handed to the driver and reads the mode as libpq does - `disable`
  plain; `allow`, `prefer`, `require`, `no-verify` encrypted and unchecked; `verify-ca`,
  `verify-full`, `verify-system` checked against the runtime's roots - for the store
  ([`providers/postgres.ts`](../src/lib/storage/providers/postgres.ts)) and for the datasource
  driver when the form's own SSL block is empty. The store's unit test asks the driver's own
  `ConnectionParameters` what it would use, so the two cannot disagree again. Not done: a CA
  for the store (`verify-full` against Cloud SQL's own CA) - the pool has no channel for a
  PEM yet.
- **4.49 The people and groups seen signing in — done (asked 2026-09-16).** The principal
  picker (§4.37) offered only what somebody had already typed into a rule, so on a fresh
  deployment behind an identity provider an administrator saw the two built-in roles and
  nothing of their own users or groups. Every sign-in now remembers the person
  (`user:<username>`) and each group the provider sent (`group:<name>`) in one document
  under `shared:principals` ([`src/lib/principals-seen.ts`](../src/lib/principals-seen.ts)):
  written only when the sign-in brings a principal the document lacks or has not seen for a
  day, capped at 5 000 with the longest unseen going first, never failing the sign-in - the
  store's trouble is a warning. `listKnownPrincipals` adds them with the source "signed in".
  Still not a directory: a group nobody has signed in with is typed once and then known.
- **4.48 An edited datasource tested with the secret the store holds — done (found
  2026-09-16).** The sheet never knows a shared datasource's password (it comes back as a
  fact: `hasPassword`, `passwordVault`), so an edit was tested with a blank one, the engine
  refused it ("client password must be a string"), and the change could not be saved at
  all. `withStoredSecret` ([`src/lib/datasources/store.ts`](../src/lib/datasources/store.ts))
  lends the stored password, connection string and client key to a draft that is still the
  same datasource - the same id, engine, host, port, user and database - and to nothing
  else, so a credential nobody may read cannot be pointed at another host through the test;
  a draft that moves the datasource types the password again. `resolveDraftConnection`
  applies it before the `${ENV}` and Vault references.
- **4.50 The datasource list read a page at a time — done (asked 2026-09-16).** One tab per
  environment was the first cut at a fleet of a hundred datasources; inside a tab the list
  now shows 25 rows, "Show more" for the rest, and a filter over what a person knows a
  datasource by - its name, id, host, database or a member's id - with the tab keeping the
  total and a caption saying how many are shown of how many match
  ([`DatasourcesTab.tsx`](../src/components/admin/tabs/DatasourcesTab.tsx), `rowMatches`,
  `PAGE_SIZE`). Client-side: the admin API already returns the whole fleet in one read. The
  same day the admin sub-tabs stopped rendering as a filled, rounded box on the dark theme:
  the base tab component's dark variants survived the class merge and painted a border and
  a background, so [`admin-tabs.ts`](../src/lib/ui/admin-tabs.ts) overrides them by name and
  the list clips its own height, which was showing a scrollbar.
- **4.51 The documentation site — done (asked 2026-09-16).** The docs were readable on
  GitHub and nowhere else. [`website/`](../website/) is an Astro + Starlight site that
  renders them: `scripts/sync-docs.mjs` copies `docs/**/*.md`, the README and SECURITY.md
  into the site's content at build time - the first heading becomes the page's title, links
  between documents become site paths, links into the source tree become GitHub links, the
  screenshots and the brand marks are staged - and `.github/workflows/docs.yml` publishes
  the build to GitHub Pages at <https://klinux.github.io/dbportal/> on every push to `main`
  that touches them. The markdown in the repository stays the only source: nothing is
  written in the site that also lives in `docs/`, and the generated copy is not committed.
  The site's folder is outside the app's lint, typecheck and tests. A ```mermaid fence is
  drawn, not highlighted: the sync turns it into `<pre class="mermaid">` and a script in
  the page's head (`website/src/components/Head.astro`, the `mermaid` package) draws it in
  the browser, redrawn when the theme flips and opened full-screen on a click, so the build
  needs no headless browser. On a wide screen the content column starts at the sidebar
  and the table of contents sits in a rail beside it, where Starlight would centre the
  column and park the table of contents at the far edge.
- **4.52 Amazon Athena as a datasource — done, unverified live (asked 2026-09-17).** The
  eighteenth type-id, `athena`, and the first provider reached through a vendor SDK rather
  than `fetch`: SigV4 is where the no-dependency rule ends, and `@aws-sdk/client-athena` also
  resolves credentials from the runtime's own chain, so a connection with no key pair runs as
  the pod's role. A statement is a job - submitted, polled to a terminal state, its rows read
  page by page, and STOPPED on every exit path, because an abandoned job scans on and bills
  on. The catalog is read through the metadata API (`ListDatabases`, `ListTableMetadata`)
  rather than with `information_schema` statements, because every statement writes an
  object to S3; one listing per database is cached for thirty seconds and cleared by DDL, and
  a database over 10,000 tables is badged as a floor. Three connection fields of its own -
  `region`, `workgroup`, `outputLocation` - the key pair in `user`/`password`, no host and no
  port; every spelling the service would refuse is refused at the form. Athena reads DDL with
  Hive's parser (backticks) and DML with Trino's (double quotes), so `quoteDdlIdentifier`
  exists for the migration generator and the SQL-DDL export. Explain is off until the JSON
  plan is measured live; the doc's §13 lists every assumption a live pass has to settle,
  since Athena has no container fixture. The transposition of `LIMIT`/`OFFSET` moved into
  `offset-before-limit.ts`, shared with Trino. See
  [`docs/providers/athena.md`](providers/athena.md).
- **4.53 "Generate Test Data" withheld on production — done (asked 2026-09-17).** The
  admin's seed panel has refused a production datasource since it shipped
  (`seedAllowed`), but the studio's row menu never read the environment, so an operator
  with write rights on production was offered a button that composes and runs INSERTs of
  invented rows. `src/lib/seed-data/policy.ts` is now the one rule both surfaces import:
  production, and a session the server decided may not write, get no handler, so neither
  explorer draws the item and the generator never mounts. The gate is a UI one, stated as
  such - a generated INSERT is an ordinary statement, and what protects production from
  one is the write policy the query route enforces (roles, approvals, tickets, freezes).
- **4.54 A database account of the portal's own, provisioned from the sheet — done, first
  cut (asked and shipped 2026-09-17).** Shipped as planned below for PostgreSQL: the
  `KeyRound` action on a PostgreSQL row of the datasources tab (store and seed-file rows
  alike) opens `ProvisionAccountSheet` (a configuration sheet, §4.8, not a centred dialog: the plan and the report need a column to scroll in), which reads the schemas with the datasource's
  own credential, takes the profile, the schemas, the agent flag and an optional DBA
  credential for that call alone, shows the plan (`POST
  /api/admin/datasources/<id>/account/plan`) with the password masked and every blocker,
  and runs it (`POST .../account`) statement by statement, stopping at the first
  refusal. `src/lib/provisioning/` holds the pure plan (`plan.ts`), the inventory queries
  (`inventory.ts`: who the bootstrap is, `CREATEROLE`, the schemas, the owners of every
  relation and whether `pg_has_role(current_user, owner, 'MEMBER')` covers them) and the
  run (`run.ts`: a provider opened outside the cache with the bootstrap credential, the
  password kept where the deployment keeps secrets). Three destinations: a store
  datasource with Vault configured gets the password written to `<mount>/data/datasources/<id>`
  (`writeKvSecret`, KV v2) and its credential swapped for `vault:kv:` references; a store
  datasource without Vault keeps it sealed on the record; a seed-file datasource gets the
  Vault write and the report shows the references to paste into the file. The audit event
  is `datasource_account` with action `provision` or `rotate`, the role name, profile,
  schemas and each statement's outcome - never the password. Rotate is the same action
  once the role exists (`ALTER ROLE ... PASSWORD`). **MySQL followed the same day**
  (`src/lib/provisioning/mysql.ts`, the engine picked in `run.ts` by
  `src/lib/provisioning/engines.ts`): the account is `'dbportal_<id>'@'%'` within MySQL's
  32 characters, created with `CREATE USER IF NOT EXISTS` and its password set with
  `ALTER USER` either way (information_schema shows an account its own grants, so an
  existing account may be unseen), one `GRANT ... ON schema.*` per schema - which covers
  the tables to come, so there is no default-privileges step and no owner to cover - and
  three optional grants: `PROCESS`, `SELECT ON performance_schema.*`, and the kill
  privilege as the server spells it (`CONNECTION_ADMIN` on MySQL 8, `CONNECTION ADMIN`
  on MariaDB 10.5.2+, nothing where only `SUPER` would do, which Cloud SQL refuses
  anyway). The wall there is the grant option: the inventory reads `USER_PRIVILEGES` and
  `SCHEMA_PRIVILEGES` for the bootstrap and blocks on a privilege it holds without
  `IS_GRANTABLE`, naming the `GRANT ... WITH GRANT OPTION` to run first; on Cloud SQL
  for MySQL the default user and every console-made user hold everything but `SUPER`
  and `FILE` with the option, so the app's credential is an ordinary bootstrap. Deferred
  from the plan: decommission on delete, the drift check, and IAM authentication.
  0.6.3: the destination is the admin's to choose (`vaultPath` as `<mount>/<path>`,
  defaulting to `datasources/<id>` on the datasource's mount), because a deployment lays
  Vault out its own way (`dbportal/prod/<app>`); the write reads the secret first and
  keeps its other keys (a KV v2 write is a whole version), and a path where the
  datasource's own credential lives under a key the write would set is a 409 - the
  portal's password replacing the application's would be an outage of the portal's making.
  **Live on Cloud SQL for MySQL (2026-09-18, 0.6.4):** the whole plan ran - the account,
  `SELECT` on the schema, `PROCESS`, `SELECT ON performance_schema.*` - and the default
  user could not pass `CONNECTION_ADMIN` on ("you need the GRANT OPTION privilege"), so
  kill from the sessions panel stays refused for the portal's account there. 0.6.5 reads
  the global privileges the bootstrap holds with the grant option (dynamic ones included)
  and leaves such a grant out of the plan with a note that says what it costs and the
  statement an administrator may run later, instead of attempting it and showing a refusal.
  First live contact (2026-09-17, 0.6.2): the bootstrap connection timed out on both
  engines because the provisioning resolver applied env and Vault but not the SSH profile
  the datasource names; it now goes through `applySshProfile` like `resolveConnection`,
  and the one-shot tunnel scope forwards it.
  Nothing else was verified against a live Cloud SQL instance yet: the ownership rules are
  those of PostgreSQL itself, the grant rules those of MySQL, and the Cloud SQL facts are
  from Google's documentation. The plan as written:
  Today the credential a datasource reaches the database with is the
  application's own, read from Vault: the portal inherits a power that is not its own, and
  nobody can audit or revoke the portal's access separately from the app's. The intended
  design, PostgreSQL first because that is what the deployments have, MySQL after:
  - **Where.** In the datasource sheet, once "Test connection" has passed with a BOOTSTRAP
    credential (the DBA's, or the app's own - the one in Vault today), an action
    "Provision the portal's account". The admin picks a profile and the schemas, sees the
    **whole plan as SQL** before anything runs - the discipline the seed panel already
    keeps - and confirms. The bootstrap credential is used once and discarded: it reaches
    neither the store, nor the audit trail, nor a log line.
  - **Two profiles, not "the permissions the portal needs".** *Read*: `USAGE` on the
    chosen schemas, `SELECT ON ALL TABLES` and `ALTER DEFAULT PRIVILEGES` for the tables
    to come, plus `pg_monitor` so the monitoring panels answer. *Read and write*: the
    same plus `INSERT`, `UPDATE`, `DELETE`, never DDL. `kill` needs `pg_signal_backend`
    and is in both; `VACUUM`/`ANALYZE` need ownership and are NOT promised - the plan
    says which maintenance operations will stay refused. The role is
    `dbportal_<datasource id>` with a generated 32-byte password; the same action creates
    `dbportal_<id>_agent` (read profile) into the `agentUser` field the agent's read-only
    execution profile (#328) already takes.
  - **Then the swap.** The password is written to Vault under the mount the deployment
    already uses, at `<mount>/datasources/<id>` with keys `user` and `password`, and the
    datasource's credential becomes a `vault:kv:` reference to it. The portal's Vault
    policy grows one capability: `create`/`update` on that prefix and nothing else. An
    audit event `datasource.account_provisioned` carries role name, schemas, profile and
    the statements that ran - never the password. **Rotate** is the same action with
    `ALTER ROLE ... PASSWORD` and a Vault write; nothing restarts, because the reference
    is resolved when the connection opens. **Decommission** on delete offers to `DROP
    ROLE` and remove the Vault key, so orphan accounts do not pile up. A **drift check**
    on the datasource's health compares the role's grants with the plan that was
    recorded and names what changed.
  - **What runs how.** Statement by statement through the bootstrap connection, each
    reported, stopping at the first refusal with the role left in the state the report
    shows (a half-provisioned role is a fact the admin must see, not something to tidy
    silently); the plan is re-runnable, every statement idempotent (`CREATE ROLE` guarded
    by `pg_roles`, grants are).
  - **Cloud SQL for PostgreSQL, where the deployments are, and what its role model
    costs.** Measured against Google's own documentation on 2026-09-17: the `postgres`
    user is NOT a superuser - it holds `CREATEROLE`, `CREATEDB` and `LOGIN` through
    `cloudsqlsuperuser`, and "you can't create database users that have superuser
    privileges". Every user created through the console, gcloud or the API is a member of
    `cloudsqlsuperuser` with those same attributes; a role created with `CREATE ROLE` in
    SQL gets only what the statement says. Three consequences shape the plan:
    1. **Create the portal's role in SQL, never through the Cloud SQL API**, or it arrives
       as a `cloudsqlsuperuser` with `CREATEROLE` and `CREATEDB` - the opposite of least
       privilege.
    2. **Ownership is the wall, and the bootstrap must be the OWNER.** PostgreSQL lets a
       role grant on an object only as its owner (or with grant option, or as a member of
       the owner), and `ALTER DEFAULT PRIVILEGES` applies to objects a named role will
       create - so it must run `FOR ROLE <owner>`, which again needs membership. Being a
       member of `cloudsqlsuperuser` does not make `postgres` a member of the app's role,
       so `postgres` cannot grant on tables the app owns; `GRANT app_role TO postgres`
       repairs that on PostgreSQL 15 and earlier (a `CREATEROLE` may grant membership in
       any non-superuser role) and needs `ADMIN OPTION` on the app role from 16 on, which
       the docs do not promise. The plan therefore reads the owners of every table in the
       chosen schemas from `pg_class`/`pg_roles` first, and says which owners the bootstrap
       covers: the app's own credential - the one in Vault today - is the owner of the
       app's schema in the ordinary case and needs only `CREATEROLE`, which an API-created
       user has. A schema with tables owned by several roles (a migrations role beside the
       app's) is reported as such, with the `GRANT <owner> TO <bootstrap>` the admin can
       run first.
    3. **Nothing the plan does needs `cloudsqlsuperuser`**: the role it creates holds
       `LOGIN` alone, and `pg_monitor`/`pg_signal_backend` are grantable by any
       `CREATEROLE`.
  - **The step after: no password at all.** Cloud SQL's IAM database authentication
    (instance flag `cloudsql.iam_authentication`, the portal's GSA added as a
    `CLOUD_IAM_SERVICE_ACCOUNT` user named by its email, `roles/cloudsql.instanceUser` on
    it) authenticates with an OAuth access token as the password - one-hour tokens, minted
    from the GSA key the deployment already keeps in Vault for exports through the same
    signing path `src/lib/gcs.ts` uses - and works over a direct TLS connection without
    the Auth Proxy. The privileges are still granted in SQL, by this same plan; what
    disappears is the password in Vault. The `pg` driver takes `password` as an async
    function, so the provider can mint a fresh token per connection. Deferred behind the
    account provisioning because it changes how a connection authenticates rather than
    what it may do, and because a token that expires mid-pool is a corner the provider
    has to own before it is offered.
  - **Out of scope for the first cut:** MySQL (same shape, `mysql.user` and `GRANT ...
    TO 'dbportal_x'@'%'`, no ownership problem), engines without SQL role management,
    and any attempt to grant on objects the bootstrap cannot: the plan names them and
    stops.
- **4.45 Secrets the chart has no field for — done (asked 2026-09-16).** Deploying the
  three roles from one GitOps repository needed `METRICS_TOKEN`, `STORAGE_ENCRYPTION_KEY`,
  `VAULT_TOKEN` and the passwords a seed file refers to, and the chart offered `extraEnv`
  for them, which writes a value into the pod spec that anyone who may read a Deployment
  reads. `extraSecretEnv` is a map rendered into one Secret, `<release>-extra-env`
  ([`templates/secret-extra-env.yaml`](../charts/dbportal/templates/secret-extra-env.yaml)),
  attached with `envFrom` to every role Deployment after the ConfigMap and hashed into the
  pod template so a rotated value rolls the pods; the values are base64-encoded as the
  release's own Secret is, so a tool that resolves placeholders in rendered manifests (the
  Argo CD Vault plugin) treats both alike. A default render is byte for byte what it was.
- **4.55 Elasticsearch 6.x on the search driver — done (asked 2026-09-18).** A 6.x cluster
  with SQL enabled refused the connect probe with HTTP 405 on `/_sql`: the cluster read
  `_sql` as an index name, because 6.x serves SQL at `/_xpack/sql` and the prefix only went
  away in 7.0. The transport now reads `GET /` once per connection, before the first
  statement, and takes the prefixed path when the payload names no other distribution and a
  major below 7 (OpenSearch is at 3.x, so the number alone would send an Elasticsearch
  connection pointed at OpenSearch after a prefix the fork never had); the cursor close
  follows the same path, a refusal of `/` is reported as the refusal it is, and an
  unreadable version takes the modern path. The mapping read goes through the type level
  6.x still has (`mappings.<type>.properties`), single and bulk reads alike. Everything sits
  in `http-transport.ts` and the seam guard now lists `/_xpack/sql` as wire knowledge the
  provider must not spell. Measured on the live cluster: the 405 on `/_sql` and the 401 on
  `/_xpack/sql`; the rest is replay
  ([`docs/providers/elasticsearch.md` §3.12](providers/elasticsearch.md)). Then (0.7.2) the
  two folders 6.x has no endpoint for: `GET /_data_stream` there is "Invalid index name
  [_data_stream]", and one such refusal sank the whole object inventory the sidebar loads
  on connect, as a toast on every open. Composable templates arrived in 7.8 and data
  streams in 7.9, so the transport keeps the release it already read (major and minor)
  and answers those two listings with an empty list, without a request, on a cluster that
  predates the kind: the objects are not in its model, and zero is the truth. A cluster it
  cannot date is asked and answers for itself.
- **4.56 Which objects each person sees, decided on the datasource — done (asked
  2026-09-18).** A search cluster opened with its superuser showed every index to everyone
  who could open the datasource, and the administrator wanted the cut made in the
  portal rather than in the cluster's own roles: per datasource, which objects exist for
  whom. A datasource may carry `objects`, rules of `match` (a name pattern) and `roles`
  (the principal vocabulary of §4.4). With no rule nothing changes. With any, a person sees
  exactly the objects some rule they hold matches, and an administrator sees everything -
  the rules are theirs to manage, and a rule that hid an object from the one person who
  can fix it would hide the mistake too. A pattern is matched, case-insensitively, against
  the object's dotted path (`public.orders`, `apim-2026.09`) with `*` for any run and `?`
  for one character; a pattern without a dot matches the relation's own name in any
  container, which is what a rule on a search cluster (no containers) or a one-schema
  database means; a matched object covers what nests under it (`src/lib/objects/rules.ts`).
  Visibility is applied on the provider every object route reads through
  (`scopeProvider`, `src/lib/objects/scoped-provider.ts`): the listing, the counts
  (recounted from the listing), the detail (a hidden object is "not found", the same
  answer as one that does not exist, so a refusal does not confirm a name) and the batch
  detail - so the tree, the autocomplete, the schema diff and the agent's grounding all
  show the same thing, and the browser is never sent the rules (they name other people's
  groups). Enforcement is on the statement, on every path one runs: the four execution
  routes, the export (the route, so the refusal is a 403 and nothing is queued, and the
  worker again), the profiler (by the object's address), a service token's queued
  execution, an alert's run (as its owner; the failure is "access") and the agent's
  statement runner all pass every statement through `referencedObjects`
  (`src/lib/sql/referenced-objects.ts`), a scanner over the statement's code - spans the
  grammar declares (comments, strings, quoted names) stepped over, relations read after
  FROM, JOIN, INTO, UPDATE, TABLE and the other words that introduce one, relation lists
  followed past aliases and subqueries as a stack by paren depth, CTE names excluded - and
  the gate (`src/lib/objects/gate.ts`, `src/lib/api/object-gate.ts`) refuses with 403 and
  audits `object_forbidden` the first name outside the scope, with the fix: a hidden object
  is not the person's, an unqualified name is placed in the session's default container
  when the provider reports one and otherwise asked to be qualified (a guessed container
  would be a guessed access decision), a wildcard name (`logs-*`, `public.*`) is asked to
  be spelled out. The scanner errs toward refusal on purpose: a statement whose leading
  keyword it does not know the reach of (`CALL`, `COPY`, `SYS`, a vendor extension) is
  refused as unreadable rather than guessed at, because a false negative is a hidden
  object read. Engines whose query language is not SQL (MongoDB, Redis) get visibility
  only, said in the admin form. The agent's persisted actor now records the session's
  groups and named roles so a drive judges the rules as the person who opened the run.
  A virtual datasource can neither carry rules nor include a member that has any: its
  statements name member tables through the member's prefix, which no rule was written
  for. Admin form: a rule list on the datasource sheet, pattern and principals per row,
  refused before posting when half-filled. Monitoring (0.8.1) reads through the same
  filter: a table's and an index's statistics by the table's address, and a slow query or
  an active session by the statement it carries, kept only when the scanner finds it
  names nothing hidden and dropped when it cannot be read at all - a statement somebody
  else ran was the one place a hidden name could still appear; the agent's operations
  readings go through it too. Limitation, stated: the rules are the portal's, and the
  datasource's credential still sees the whole engine.
- **4.57 The bot holds its own request, and the thread decides — done (asked
  2026-09-20).** A Slack bot that judges statements itself had nowhere to put the ones it
  would not run: the portal's queue only held what the portal's policy held (a write on a
  datasource with `writeApproval`, a guardrail, a token with `requireApproval`), so an
  `UPDATE` with a `WHERE` the bot distrusted either ran or went to a human by hand. Two
  additions to `POST /api/v1/executions` (§4.10). `review: { reason }` holds the request
  for a reviewer whatever the datasource would have let run, like a guardrail the bot
  raised itself; the reason (trimmed, at most 500 characters, required when `review` is
  given) is stored on the record, shown as a badge on the reviewers' page, in the Slack
  announcement ("Held for review by the requester: …", beside the guardrail's name when
  one tripped too) and in what `GET /api/v1/executions/[id]` returns. And the announcement
  with its Approve/Reject buttons (§4.24) now goes into the thread the request named
  (`reply`) as well as to `SLACK_APPROVALS_CHANNEL`, so the team that watches the thread
  decides where the request was made; either copy settles the request, and the other
  answers "already decided" when pressed later. Both posts are best effort on their own,
  and a deployment with no reviewers' channel still announces in the thread. Nothing
  else moved: who may decide is still the datasource's `approverRoles` through a named
  role whose members include `user:slack:<id>`, two reviewers still means two, and the
  outcome still lands in the thread. The guide for the team that maintains such a bot,
  what to set up once, what to send, what comes back and what the bot stops doing, is
  [`docs/BOT_INTEGRATION.md`](BOT_INTEGRATION.md).
- **4.58 The bot brings the approvals it already collected — done (asked 2026-09-22).**
  A team whose chat bot already runs an approval flow of its own (a thread where named
  approvers react, a rule about how many are needed) had each write approved twice: once in
  the thread, then again on `/admin/approvals`, because the condition in
  `submitExecution` (`src/lib/executions/store.ts`) queued every write on a datasource with
  `writeApproval` regardless. Two additions. On the service token, `trustedApprovals`
  (`ServiceTokenRecord`, off unless the checkbox in `Security → Service tokens` is
  ticked): the operator's statement that this bot's approval flow was reviewed and its
  word about approvers is accepted. On `POST /api/v1/executions`,
  `approvedBy: [{ reviewer, at }]` (1–10 entries; `reviewer` free text like `onBehalfOf`,
  trimmed to 200 characters; `at` an ISO instant): the people who approved where the bot
  lives. With both, a write on a datasource with `writeApproval` is approved by policy and
  runs at once, the approvers on the record and on the audit line as `approved_by` — a
  field of its own, apart from `reviewer`, so the trail always says whether a decision was
  taken in the portal or declared from outside. **What `approvedBy` does not do, by
  design:** it lifts `writeApproval` only. A guardrail (§4.15), the bot's own `review` hold
  (§4.57) and a token with `requireApproval` still queue, whoever is declared — those say the
  *statement* is suspect, and no count of approvers elsewhere answers that; the guardrail
  in particular is the portal's last word on a statement nobody should have approved.
  The portal does not count the approvers either: how many a change needs is the bot's
  rule, taken with the team that runs it. `approvedBy` from a token without
  `trustedApprovals` is refused with 400, as is a malformed list, the message naming the
  entry — refused, never ignored, so a bot that believes it declared approvers is not left
  with a queued write and no idea why. Without the field nothing changed. Two additions on
  merge: an entry naming the requester (`onBehalfOf`, case-insensitively) is refused with
  400 — the four-eyes rule the portal applies to its own decisions (§4.24) holds for a
  declared approval too; and when the request still waits (a guardrail held it), the
  declared approvers are shown on the reviewers' page and in the Slack announcement, so the
  reviewer sees what the bot already collected.

- **4.59 The reviewer decides where the bot lives, and the token relays it — done (asked
  2026-11-05).** A request a guardrail held (§4.15) is decided by a reviewer — on
  `/approvals`, or by the Slack buttons (§4.24) when the portal can receive the click. A
  deployment with no inbound path from the chat (portal and bot both internal, Socket Mode
  the only channel) left the reviewer a link and a context switch: read the thread, open
  the portal, find the row, decide. One addition on the service token and one route. On the
  token, `trustedReviews` (`ServiceTokenRecord`, off unless the checkbox in `Security →
  Service tokens` is ticked): the operator's statement that this bot's decision flow was
  reviewed and its word about WHO decided is accepted. On
  `POST /api/v1/executions/[id]/decision`, `{ decision: "approve" | "reject", reviewer,
  note? }` (`reviewer` free text like `onBehalfOf`, trimmed to 200 characters): the
  decision a reviewer made where the bot lives. What bounds the relay: the token reaches an
  execution only when it was queued by a token the reviews token is PAIRED to — itself, or a
  token named in `reviewsFor` (`ServiceTokenRecord`, token names, set beside the checkbox at
  creation) — and the execution's datasource is in the token's own allowlist. Scoping by
  `requester` alone once made every real relay 404, because `trustedReviews` and
  `trustedApprovals` are mutually exclusive (§4.58) so the reviewing token never queued
  anything; but scoping by the datasource alone was too wide — a reviews token with an empty
  allowlist (every datasource) could decide a request from any unrelated bot that shared one.
  The pairing is the fix: a reviews token speaks only for the bots it was declared to serve.
  A token that queues AND decides its own requests needs no list, since itself is always
  served. The named reviewer must pass the datasource's own
  `approverRoles` — the same `canReview` the page and the Slack buttons apply
  (`withNamedRoles` on the name, so membership is the named roles', never the token's) —
  and the person the request is for cannot decide it (§4.24 against the `subject`, since
  the record's requester is the token). What stays trusted, by the operator's choice as in
  §4.58: that the named person really chose — Socket Mode authenticates the click to the
  bot, but gives it nothing to forward as proof; the reviewer is free text like
  `onBehalfOf`, so the relay can name anyone the roles list — that is the breadth being
  accepted, and the checkbox says so. Three consequences of that trust being the token's.
  A datasource with `approvalsRequired: 2` (§4.28) refuses a relayed APPROVE outright: two
  reviewers exist so that no single actor releases the statement, and the relay is one
  actor whatever names it sends — those decisions stay on the page; a relayed REJECT is
  taken, because either reviewer's rejection ends the request and runs nothing.
  `trustedReviews` and `trustedApprovals` (§4.58) cannot live on the same token — together
  they would declare the approvals that release a write and then decide what that
  declaration left pending — so the bot that queues with `approvedBy` and the one that
  relays decisions hold different tokens. And the audit line carries `via: token:<name>`,
  so a relayed decision never reads as a click on the page. The decision is the page's
  `decideApproval` and the run is `settleDecision`, so the two-reviewer rule, the 409 on a
  settled record and the audit shape are otherwise the same. The decision write itself is
  CONDITIONAL on the stored row still being pending (`putApprovalIf`, on the storage
  provider): decideApproval is read-check-write, and two concurrent deciders — a page
  click racing a relay, or a caller's retry — would otherwise both see pending and both
  enqueue a run of the statement. Exactly one wins; the loser gets the same 409 a late
  decision gets. That closes a race the page alone already had, which the relay's
  retrying, automated path made worth fixing now. This arbitration is the terminal
  transition OFF pending (a reject, or the final approval). The FIRST of two approvals
  keeps the row pending, so two concurrent firsts are last-writer-wins: one approval is
  dropped, but the request stays pending and asks for another — nothing runs
  under-approved. Strict 1-of-2 serialization needs per-approval provenance and is
  deferred (§4.28). A token without `trustedReviews` is
  refused with 403 naming the flag; a reviewer outside `approverRoles` with 403 naming the
  datasource — refused, never ignored, for the same reason §4.58 refuses a malformed
  `approvedBy`. The relay's session is built from the reviewer's name alone, with no
  groups: `approverRoles` by `group:` and the default (`admin`) always refuse it — closed
  by construction, like the Slack buttons' session. And the four-eyes check compares
  identity STRINGS: a subject named by chat id and the same person named as reviewer by
  e-mail pass it — the relay's caller is told to authenticate the press on its own side,
  where both identities are known.
- **4.60 Who uses the portal — done (asked 2026-11-17).** An administrator had no way to
  see who signs in: the people were remembered (§4.49) only to feed the principal picker,
  and the sign-ins sat in the audit record one event at a time. Security → **Users**
  ([`UsersTab`](../src/components/admin/tabs/UsersTab.tsx), `GET /api/admin/users`,
  [`src/lib/portal-users.ts`](../src/lib/portal-users.ts)) lists everybody seen signing in,
  most recent first: the role, groups and method (password or SSO) of their last sign-in,
  first and last sign-in, and how many `login_success` events the audit record holds for
  them over the last 30 days. Built on what existed, no new table: a person's `user:`
  entry in `shared:principals` now also keeps `role`, `groups` and `method`, and refreshes
  hourly (groups stay daily) or at once when any of the three changes; the counts are one
  bounded read of the record (20 000 events, past which the page says the counts are a
  floor), and a record that cannot be read leaves the people listed with the counts
  unknown. An entry remembered before this shows a dash for the role until that person
  signs in again. Deliberately not "who is online": sessions are signed cookies the server
  does not list; the nearest honest answer, last activity from the audit record, is left
  for when somebody asks. Read-only - who may sign in stays the identity provider's call.

## 5. Decisions already taken

- **TypeScript stays.** The 50k-line driver layer is the main asset; rewriting the backend
  in Go would throw it away to gain a static binary. If a Go component ever makes sense it
  is a wire-protocol proxy beside dbportal, not inside it.
- **UI and API will be separated** eventually (the Next.js monolith with API routes is the
  weakest structural point), but not before 4.1 and 4.2 ship.
- **Rebrand is a separate, deliberate pass, in layers.** Many occurrences are functional:
  storage keys (`libredb_*` collections, `libredb-storage.db`), env var names, the `libredb`
  engine type and its `@libredb/libredb` dependency, the audit line schema
  `dbportal.audit.v1`, the chart name `charts/dbportal`. Do not mass-replace.
  - *Layer 1 — what the browser shows* (done): login page rebuilt around the dbportal
    lockup and three product statements (`src/components/brand-mark.tsx`); the upstream
    marketing hero (engine showcase, install-channel counts, connection-string ticker,
    social row) and the "star us on GitHub" prompt were removed rather than reworded, since
    none of them describes this product. Sidebar lockup, repository link, error page.
  - *Layer 2 — operator-facing strings* (done): startup banner (the "star the project"
    line became a plain `Source:` line), bootstrap/preflight/agent-config console messages,
    the agent's system prompt, the Trino kill message, the container bind-resolver log
    prefix, `.env.example` / Dockerfile / compose headers, and the product name across
    `docs/`. What `docs/` still says about the *npm package*, the *npx launcher* and
    *libredb-platform* described upstream channels this snapshot removed (§6); that docs
    audit was done 2026-09-13 with layer 3, and `docs/ui/login-page.md` was rewritten for
    the page layer 1 built.
  - *Layer 3 — with migration* (done 2026-09-13):
    - `LIBREDB_*` env vars → `DBPORTAL_*` through `readEnv()` in
      [`src/lib/config/env-alias.ts`](../src/lib/config/env-alias.ts): the old name is read
      when the new one is unset, with one deprecation warning per name. The container's
      `LIBREDB_BIND` and the e2e script's `LIBREDB_MAIN_CHECKOUT` fall back the same way.
      **Drop the fallback one release after this.**
    - Browser storage keys `libredb_*` → `dbportal_*`, moved on first read
      (`migrateLegacyKey`); the server-migration flag accepts both; the DOM event is
      `dbportal-storage-change`. The theme key is a clean slate (the default theme once).
    - Default SQLite path `./data/dbportal-storage.db`; when unset and only the old
      `libredb-storage.db` exists, that file is used (`resolveStorageSqlitePath`).
    - Audit line schema id `dbportal.audit.v1` — a contract change for log consumers, done
      once here rather than kept forever.
    - Default accounts `admin@dbportal.test` / `user@dbportal.test`; while `ADMIN_EMAIL` /
      `USER_EMAIL` are unset the old `@libredb.org` addresses still log in (`legacyEmail`).
    - Chart `charts/dbportal` (helper names, labels, tag prefix `dbportal-`), health
      `service: "dbportal"`, Trino `X-Trino-Source: dbportal`, container lib path.
  - *Layer 4 — the design tokens* (done 2026-09-16): the studio still painted LibreDB's
    zinc neutrals, Tailwind's blue-600 and the Geist faces; `docs/DESIGN.md` is now what the
    app paints. [`src/styles/theme.css`](../src/styles/theme.css) carries the handoff's
    neutrals (canvas `#F4F6F8` / `#0B0E14`, ink `#0B0E14`, the `#D7DDE4` / `#C3CBD4` and
    `#1A202A` / `#232A36` borders, the two text ramps), the signal blue `#1F6FEB` with its
    hover and dark `#4E96FF`, and the committed / pending / denied triples for the three
    state roles - a text step one shade under the handoff's chip text where the token is
    also painted over its own wash at 25% and has to clear AA there
    (`tests/unit/theme-accent-contrast.test.ts` measures every one). The identity hues -
    which engine, which panel - are not in the handoff and keep their Tailwind steps.
    `globals.css` and the embedded workspace carry the same values on the shadcn tokens,
    radii are 4 / 6 / 10 / 12 px and every shadow utility paints none ("structure is 1px
    borders only"); the charts' neutrals, the Monaco themes and the diagram export ground
    follow. IBM Plex Sans and Mono are self-hosted from `src/app/fonts/` (SIL OFL) under the
    CSS variable names the Geist faces had, so nothing embedding the studio renames. The
    dark contract in the token tests changed with it: they pin the handoff's values now,
    not the pre-token literals. Still Tailwind's: the seventeen engine hues.
  - *Never*: the `libredb` engine type and the `@libredb/libredb` package.
- **Out of scope:** desktop apps, marketplace listings, npm library packaging, extending the
  AI agent.
- **No organisation names in this repository.** It is public and personal until adopted.

## 6. What was removed in the snapshot (so nobody goes looking for it)

`desktop/` (Tauri), `packaging/` (Snap, Flatpak, winget, Chocolatey, Homebrew, deb/rpm
launcher), `deploy/` (10 PaaS templates), `operator/` (OLM), `distribution/`, `loop/`,
`bin/` (npx launcher), `tsup.config.ts` + `tsconfig.lib.json` (npm library build), the
translated READMEs, `CONTRIBUTORS.md`, SonarCloud/Codecov config, 14 upstream workflows,
and ~40 tests that pinned those files. `src/exports/` is still present because tests
reference it; it can go with the UI/API split.

## 7. Working on the repo

- `make dev` / `make stop` bring the local environment up and down (PostgreSQL from
  the `postgres` service of `database-compose.yml` plus `bun run dev`); `make help` lists the rest.
- `bun run lint` · `bun run typecheck` · `bun run build`
- Core tests: `bash tests/run-core.sh` — **per-file processes on purpose**; `bun test` over
  several directories at once produces ~150 false failures from `mock.module` leaking.
- Component tests: `bash tests/run-components.sh`
- Integration tests need `docker compose -f database-compose.yml up -d`.
- Coverage gate: 100 % line coverage (`bun run coverage:check`). New code ships with tests.
- Known local-only failure: `tests/unit/db/sqlite-driver.test.ts` needs `node:sqlite`,
  present in bun ≥ 1.4 (CI pins 1.4.2).
- Chart tests render with `helm`; run `helm dependency build charts/dbportal` once.
- Image: `ghcr.io/klinux/dbportal:main` on every push to `main`; `v*` tags publish semver
  + `latest`. Chart `appVersion` must equal `package.json` version (`bun run chart:check`).
