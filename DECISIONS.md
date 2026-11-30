# DECISIONS — LLC Filing Funnel / Data Spine

Living, append-only architectural decision log. Same discipline as
`florida-business-launchpad/GAPS.md`: append immediately, in the same
response a decision is made — never wait for a summary or session end.
**Never edit an existing entry.** A reversed or changed decision is a new,
appended entry that names which earlier entry it supersedes; the original
stays exactly as written.

Format per entry: `## <date> — <decision>` heading, followed by
**Rationale** and **Supersedes**.

---

## 2026-08-11 — The durable data store is the existing Supabase Postgres project, accessed via the `pg` driver directly

**Rationale:** the project already had a Supabase Postgres instance
provisioned (`cedwebrzbpjwusbshdiu`) — unused, with an empty schema — rather
than nothing. Using it avoids standing up a second Postgres instance for no
reason. Access is plain SQL via `pg`, not the Supabase JS client — no
Supabase Auth/Storage/Realtime/Edge Functions anywhere in this build.

**Supersedes:** the original framing in the data-spine kickoff request,
which said "Postgres on Render preferred."

---

## 2026-08-11 — Frontend must never touch Supabase

**Rationale:** only the server owns the database connection. Keeps the
Supabase project's credential surface entirely server-side — the frontend
has none of it, so there's nothing there to leak or misuse.

**Supersedes:** —

---

## 2026-08-11 — `DATABASE_URL` uses Supabase's session pooler (port 5432), never the direct connection or the transaction pooler (port 6543)

**Rationale:** the direct connection (`db.<ref>.supabase.co:5432`) is
IPv6-only and unreliable from hosted runtimes like Render. The transaction
pooler (port 6543) disables prepared statements and session-level state,
which breaks advisory-lock-based migration tooling and will break the
planned `SELECT ... FOR UPDATE SKIP LOCKED` job-claiming pattern in the CRM
sync queue. The session pooler (`aws-<region>.pooler.supabase.com:5432`) is
the only option compatible with both.

**Supersedes:** —

---

## 2026-08-11 — `pg` pool capped at `max: 5` everywhere this project connects to Supabase

**Rationale:** free-tier shared-CPU Micro instance has limited connection
headroom. An exhausted pool presents as a hung request or timeout, not an
obvious "pool size" error — capping it low and explicitly avoids hours of
misdiagnosis chasing a phantom code bug.

**Supersedes:** —

---

## 2026-08-11 — CRM sync uses a `crm_sync_queue` table with transactional enqueue

**Rationale:** the queue insert must commit in the *same transaction* as the
originating `filing_sessions`/`filing_events` write — if the write succeeds
but the enqueue doesn't (or vice versa), that's exactly the kind of silent
data loss this whole build exists to prevent. Job claiming uses
`SELECT ... FOR UPDATE SKIP LOCKED` so multiple workers/poll cycles can't
double-process the same row. A Zoho `401` triggers one token refresh + retry
that does **not** count against `max_attempts` — a token expiry isn't a
"real" failed attempt and shouldn't burn down the retry budget.

**Supersedes:** —

---

## 2026-08-11 — The data-spine backend lives at `llc-filing-intake/server/`, deployed as its own Render Node Web Service

**Rationale:** the Cloudflare Worker runtime can't hold persistent Postgres
connections or run multi-statement transactions without a paid Hyperdrive
add-on — incompatible with the transactional-enqueue + `SKIP LOCKED` queue
design above. Sharing the existing Flask/gunicorn PDF service's process
would let CPU-bound WeasyPrint renders starve transactional session writes.
Not `florida-business-launchpad` (frontend-only) and not a new standalone
repo (keeps all backend pieces — Worker, PDF service, data spine — in one
place).

**Supersedes:** —

---

## 2026-08-11 — Migration direction: Express becomes the single owner of all Zoho CRM writes; the Worker becomes a thin edge layer

**Rationale:** keeps three services with clean, non-overlapping ownership —
Cloudflare Worker (edge routing, Sunbiz proxy, forwards CRM-bound requests
to Express), Express (durable store, session state, all Zoho writes, sync
queue), Flask/gunicorn (PDF rendering only) — instead of Zoho logic
duplicated across runtimes. Not built yet; this is the direction to build
*toward*. Any place where Zoho logic would need to be copied across
runtimes in the meantime should be flagged and reported, not copied.

**Supersedes:** —

---

## 2026-08-11 — The Express service gets its own, fresh Zoho OAuth client credentials

**Rationale:** keeps the Worker's and Express's Zoho access independently
revocable during the migration window described above — a credential
problem in one runtime can't take down the other, and the eventual cutover
doesn't require synchronizing a shared credential.

**Supersedes:** —

---

## 2026-08-11 — Payment processor is Stripe; no alternatives evaluated

**Rationale:** explicit decision, not derived — stated directly rather than
left open for a build-time evaluation.

**Supersedes:** —

---

## 2026-08-11 — Stripe integration uses hosted Checkout, not a custom card-collection UI

**Rationale:** hosted Checkout keeps PCI scope minimal (no raw card data
ever touches this project's servers or client code) and avoids building and
maintaining a custom payment form, which is a much larger and riskier
surface than this build needs to own.

**Supersedes:** —

---

## 2026-08-11 — Prices are Stripe Price IDs, not numbers computed or stored client-side

**Rationale:** directly closes the pattern flagged as a gap during the
funnel audit (`GAPS.md` #2 in `florida-business-launchpad`) — package/addon
totals were computed in the browser and never reached any backend. Using
Stripe Price IDs as the single source of truth means the price actually
charged is whatever Stripe's dashboard says it is, never a number the
client computed and the server trusted blindly.

**Supersedes:** —

---

## 2026-08-11 — Deployment split: Claude builds code + deploy config only; the user provisions and deploys

**Rationale:** standing rule of this engagement (never push to main, never
touch the user's cloud accounts) applied concretely to Render. Deliverables
are `render.yaml`, `.env.example`, a `/health` endpoint, and `DEPLOY.md` —
not a live, Claude-provisioned service. The user deploys the skeleton once
those four things exist and migrations run clean locally against Supabase,
*before* the sync worker is written — so DB/network connectivity gets
proven while the only thing that can break is a health check, not while
debugging connectivity and queue logic simultaneously.

**Supersedes:** —

---

## 2026-08-11 — Render service starts on the free tier now; upgrade to a paid Starter (always-on) instance before Stripe goes live

**Rationale:** a free Render web service spins down after inactivity, which
stops the in-process `node-cron` CRM-sync poller — queued syncs stall until
the next inbound request wakes the service. Acceptable pre-launch (no real
customers, no real money moving yet); unacceptable once Stripe is live,
since a stalled sync queue at that point means real orders sitting unsynced
to CRM. `DEPLOY.md` carries a "before Stripe goes live" checklist item for
the upgrade, plus adding a Render Cron Job sweeper for stuck rows. The
poller interval is a configurable env var so it can be tuned without a code
change.

**Supersedes:** —

---

## 2026-08-11 — `/health` always returns 200 (with `db: "connected"|"error"`); `/ready` returns 503 when the database is unreachable

**Rationale:** Render's own health check is pointed at `/health` — a 200
there regardless of DB state prevents Render from crash-looping the service
over a transient DB blip (e.g., Supabase free-tier auto-pause). `/ready` is
a separate, stricter endpoint for the user's own manual verification and
for the sync worker to gate on later, where a non-2xx genuinely should mean
"don't proceed."

**Supersedes:** —

---

## 2026-08-11 — Never push to `main` in either repo; the user pushes

**Rationale:** standing rule, reinforced explicitly during the merge-sequence
work: "I push. You never push." Every merge Claude performs lands on a
local `main` only; publishing to the remote is always a separate, explicit
action the user takes themselves.

**Supersedes:** —

---

## 2026-08-11 — `chore/remove-unused-supabase-client` merged to `main` in `florida-business-launchpad` (local merge, not pushed)

**Rationale:** zero call sites confirmed before merge (dead code — an
unused Supabase client scaffold, empty schema); independent of and safe
ahead of the rest of the data-spine work, so it shipped first rather than
waiting behind everything else.

**Supersedes:** —

---

## 2026-08-11 — `.env` being tracked in `florida-business-launchpad`'s git history is fixed going forward only; git history is not rewritten

**Rationale:** the keys exposed (Google Places API key, and until removal,
the Supabase publishable/anon key) are client-exposed-by-design
"publishable" keys, not deep secrets. A `filter-repo` history rewrite isn't
judged worth it for two non-critical keys across multiple branches/remotes.

**Supersedes:** —

---

## 2026-08-11 — `chore/untrack-env-file` (florida-business-launchpad) held unmerged pending confirmation of how the Lovable-hosted build sources `VITE_*` vars

**Rationale:** merging blind risks silently breaking the live build if
Lovable's build reads the committed `.env` file rather than its own
separately-configured environment variables — this can't be confirmed from
either repo alone; needs a check of the Lovable project dashboard.

**Supersedes:** —

---

## 2026-08-11 — `GAPS.md` (florida-business-launchpad) is a living register for the whole project, not a one-time audit artifact

**Rationale:** append on discovery, in the same response; never
delete/renumber/rewrite a row; only Status/Commit SHA/Re-verified may be
updated; re-verify every OPEN P0/P1 row against the current tree whenever
`main` has moved since the last session, before any build work.

**Supersedes:** —

---

## 2026-08-11 — `DECISIONS.md` follows the same append-only discipline as `GAPS.md`

**Rationale:** a decision log that can be silently edited after the fact is
worthless as a record of what was actually decided and why, at the time.

**Supersedes:** —

---

## 2026-08-11 — `DECISIONS.md` and `GOVERNANCE.md` live in `llc-filing-intake`, not `florida-business-launchpad`

**Rationale:** data-spine architecture/process decisions and standing rules
belong with the backend they govern, not the frontend funnel repo. `GAPS.md`
stays in `florida-business-launchpad` — correct as originally placed, since
it tracks that repo's funnel defects specifically.

**Supersedes:** the initial placement of `DECISIONS.md` in
`florida-business-launchpad` (same content, no data lost — see that repo's
git history, commit `8ea4bb5`, for the original).

---

## 2026-08-11 — No more than 3 unmerged branches per repo at any time; a 4th requires reporting the backlog first

**Rationale:** six branches with nothing merged is how the audit went stale
the first time — unmerged work isn't doing anything for anyone, and it's
easy to lose track of what's actually landed versus what's still sitting on
a branch.

**Supersedes:** —

---

## 2026-08-11 — `DECISIONS.md` rewritten in per-entry Markdown-heading format, replacing the original table format

**Rationale:** explicit format change requested — `## <date> — <decision>`
heading with **Rationale**/**Supersedes** fields reads better for prose-heavy
entries than a wide Markdown table does, and scales better as entries
accumulate.

**Supersedes:** the original table-format `DECISIONS.md` (same 16 decisions
carried forward here, content-preserved, reformatted only — see this repo's
git history, commit `b358b80`, for the original table version).

---

## 2026-08-13 — Render service deploys on Starter ($7/month), always-on, from the start — not free tier

**Rationale:** decided ahead of the original "free tier now, upgrade before
Stripe" plan. Deploying always-on from day one avoids the spin-down risk
entirely rather than accepting it temporarily and remembering to upgrade
later. `render.yaml` (`plan: free` → `plan: starter`) and `DEPLOY.md`'s
service-settings table and "before Stripe goes live" section updated to
match — the free-tier spin-down caveats there no longer apply. The Cron Job
sweeper backstop and poller-interval-tuning items from that section remain
valid regardless of plan tier (an always-on plan doesn't guarantee zero
restarts) and were kept, reframed as general hardening rather than a
tier-upgrade migration step.

**Supersedes:** the 2026-08-11 entry above ("Render service starts on the
free tier now; upgrade to a paid Starter (always-on) instance before Stripe
goes live") — that entry stays exactly as written; this is the update.

---

## 2026-08-13 — Data-spine skeleton deployed; live connectivity verified

**Rationale:** confirmed directly, not transcribed from a report —
`curl https://llc-data-spine.onrender.com/health` returns `200`,
`{"status":"ok","db":"connected","migrations":null}`. `migrations: null`
is correct at this point: the Gate 1 skeleton shipped with zero `.sql`
migration files, so there's nothing to report as applied. This is the
starting point for Gate 1's schema build (this same session).

**Supersedes:** —

---

## 2026-08-13 — Gate 1 schema migrations use the existing custom migration runner, not node-pg-migrate

**Rationale:** the Gate 1 schema task specified `node-pg-migrate`, which
is not a current dependency of `server/` — adding it would be a new
third-party dependency, an explicit stop-condition of this session's own
autonomous-mode rules (and standing rule: never add a dependency without
listing it and waiting for approval). The existing runner
(`server/src/db/migrationRunner.ts`, shipped in the Gate 1 skeleton) already
does the functionally equivalent job: numbered `.sql` files in
`server/migrations/`, applied in order inside their own transaction,
tracked in a `schema_migrations` table, safe to re-run. It has no
down-migration/rollback support, unlike `node-pg-migrate` — acceptable for
this phase; flagged in `GAPS.md` if that's ever actually needed. Used this
instead of stopping the session to ask, since a suitable
already-approved-by-existing-use alternative was available.

**Supersedes:** —

---

## 2026-09-09 — Schema/migration drift: 8 migrations (0004–0011) existed live in Supabase with zero corresponding files or application code anywhere in git

**Rationale/finding:** starting Gate 2 (payment/fulfillment build) on a new
branch (`feat/gate2-backend`, off `main` at `ac3930e`), I queried the live
Supabase project (`rtivwkqsuuvbkvdudgnd`) directly via the Supabase MCP
tools before writing any code, per this repo's own rule 4 (never trust a
filename/route/comment — verify the executing state). `schema_migrations`
on the live project had 11 rows, not the 3 that `server/migrations/`
contains on `main` or on `feat/data-spine`:

```
0001_filing_sessions                              2026-08-13
0002_filing_events                                2026-08-13
0003_crm_sync_queue                                2026-08-13
0004_filing_sessions_filing_data                  2026-08-27
0005_registered_agent_acceptance                  2026-08-27
0006_orders                                        2026-08-28
0007_orders_payment_status_crm_deal               2026-08-28
0008_stripe_webhook_events                         2026-08-28
0009_filing_sessions_payment_status_non_authoritative  2026-08-28
0010_orders_fulfillment_status                     2026-09-01
0011_fulfillment_transmissions                     2026-09-01
```

Migrations 0004–0011 added exactly the 5 undocumented tables (`orders`,
`stripe_webhook_events`, `filing_documents`, `fulfillment_transmissions`,
`registered_agent_acceptances`) plus `filing_sessions.filing_data` and
`filing_sessions.registered_agent_status`, with column/table `COMMENT`s
that explicitly name application files that do not exist in this repo at
any commit (`webhook/stripeWebhookService.ts`,
`fulfillment/fulfillmentWorker.ts`, `server/src/pdf/types.ts`). This is
strong evidence a prior planning pass designed this schema and applied it
directly to Supabase (outside git, outside the migration runner) as
forward documentation of intended Gate 2 code, then neither the `.sql`
files nor the code were ever committed. No concurrent session conflict —
`git fetch` shows only the already-known stale `feat/data-spine` branch;
nothing new was pushed by anyone else.

**Action taken:** wrote `server/migrations/0004_*.sql` through
`0011_*.sql`, named to match the `schema_migrations.version` strings
exactly (so the existing migration runner recognizes them as already
applied and skips them — no re-execution against the live DB, no risk of
"already exists" errors). Full column/constraint/index/FK fidelity was
verified two ways before committing: (1) `list_tables` (verbose) plus raw
`pg_constraint`/`pg_indexes` queries against the live project, compared
column-by-column; (2) the exact concatenated content of all 11 files run
against a throwaway `migration_test_gate2` schema on the *same* live
project (via `execute_sql`, wrapped in `CREATE SCHEMA` / `DROP SCHEMA
CASCADE`, never touching `public`), with the resulting column sets
diffed against the live `public` schema and found identical. This is a
best-effort reconstruction, not a recovered original: the exact original
grouping of a few individually-optional statements (e.g., which of the
two duplicate `checkout_status`-indexing statements landed in which file)
is inferred, not recoverable, since the real files never existed. This
does not affect correctness — nothing here is being re-run against the
live database, only recorded for git history and for reproducing the
schema in a fresh environment.

**Secondary finding, same investigation:** every table in `public`
(including the three tables in migrations 0001–0003, which contain no
`ENABLE ROW LEVEL SECURITY` statement) has `rls_enabled = true` live, with
**zero** rows in `pg_policies`. This was not done via any migration file
either — almost certainly a manual dashboard action (Supabase's Security
Advisor flags public tables without RLS). With no policies and RLS
enabled, only a role with `BYPASSRLS` (e.g., the `postgres` role used by
the session-pooler connection string per standing rule 9) can read/write
at all — which matches Gate 1's `POST /api/session/stage` working
correctly today, so this is not currently a live blocker. Standing rule 9
already forbids building against Supabase Auth, and RLS policies here
would functionally require an `auth.uid()`-shaped identity model this
project doesn't have — so no policies were authored. To stop compounding
the drift, the *new* tables created in 0005/0006/0008/0011 above do
include an explicit `ALTER TABLE ... ENABLE ROW LEVEL SECURITY;` (matching
live state, now captured in git), but 0001–0003 were left exactly as
originally written per this repo's immutability rule for already-applied
migrations — the live RLS-enabled-with-no-policies state on those three
tables remains real but uncaptured in any file, which is a permanent,
accepted gap in the historical record, not something a later migration
should silently paper over.

**Supersedes:** —

---

## 2026-09-09 — Stripe catalog drift: real Products/Prices for this exact business already exist in Stripe test mode, with zero reference anywhere in this repo

**Rationale/finding:** before designing the Offer Master (needed to satisfy
the frozen rule "browser sends line-item identifiers only, server resolves
against an approved commercial catalog"), I checked the connected Stripe
account via the Stripe MCP tools rather than assuming none existed. The
connected account (`acct_1ChHmZDo01bXdbWS`, "Damian Knowles", **test
mode**) already has a full, coherent product catalog for this exact
business, with a consistent `offer_sku`/`offer_version`/`crm_intent`
metadata convention someone clearly designed on purpose: DIY state fee
($125), DIY service/processing fee ($4, flat — not a computed
percentage), DIY Certificate of Status ($5, "standard and included"),
DIY certified-copy add-on ($30, optional), FastTrack ($499, single
bundled Price), Premium ($999, single bundled Price), EIN Filing ($299),
EIN Filing Express/same-day ($449, **flagged in its own Stripe metadata
as `pricing_status: PLACEHOLDER_PENDING_DAMIAN_CONFIRMATION`**),
Registered Agent 3-year service ($100), and a Company Credentials Kit
($89, "launch price, thin margin by design" per an earlier, now-inactive
$147 price on the same product). An earlier, cruder single combined DIY
price ($129) exists but is inactive — superseded by the itemized
125+4+5=$134 breakdown, evidence this catalog was iterated on
deliberately, not thrown together. None of this — no Price ID, no
product ID, no amount — appears anywhere in `llc-filing-intake` or
`florida-business-launchpad` at any commit. This is the same shape of
finding as the Supabase schema drift above: real, thought-through
commercial work done directly against a third-party console, never
captured in this repo. Confirmed test mode (`livemode: false`) before
touching anything — no risk of live financial exposure either way, and
no live Stripe object was created or modified to make this finding.

**Action taken:** `server/migrations/0012_offer_master.sql` creates an
`offers` table (the Offer Master called for in the Gate 2 brief — offer
code + version as a real row, not just a price field; `internal_cost_cents`
apparently unset, was left `NULL` rather than fabricated — an early
Gate 2 build decision boundary, see below) and seeds it with these
**real, discovered** Price/Product IDs — no new Stripe objects were
created to populate it. `EIN_FILING_EXPRESS` is seeded `status='draft'`,
not `'active'` — mechanically un-sellable until a human flips it — because
Stripe's own metadata already flags that exact price as unconfirmed; I
am not the one who gets to confirm it. This also supplies concrete
evidence toward two of the five decision boundaries this task named
(logged as evidence, not resolution — still reporting both as open,
since finding an existing artifact isn't the same as an explicit
confirmation): the DIY processing-fee mechanism (boundary #2) already
exists as a flat $4 line item rather than a computed surcharge; and
boundary #5 (is the $5 Certificate of Status inside or on top of
FastTrack/Premium) is sharper now that FastTrack/Premium are confirmed
single, non-itemized bundled Prices with no separate cert-of-status line
wired to either — so it's genuinely unanswered, not merely undocumented.

**Supersedes:** —

---

## 2026-09-09 — P0 SECURITY FIX: `filing_sessions.payment_status` was client-writable and directly gated real Zoho Deal creation

**Rationale/finding:** migration 0009 (reconstructed earlier this
session) carries a Postgres `COMMENT` claiming
`filing_sessions.payment_status` was already made non-authoritative and
non-client-writable as part of "Gate 2's payment-authority security
fix." Reading the actual executing code (standing rule 4 — never trust a
comment/filename, verify the code), that fix had **not** actually been
applied: `server/src/routes/session.ts`'s `SESSION_FIELDS` whitelist
still included `payment_status` (and `crm_lead_id`, `crm_deal_id`,
`crm_sync_status`, `crm_last_synced_at`, `pdf_generated_at`,
`pdf_storage_ref`), and `server/src/zoho/client.ts`'s
`realZohoClient.syncSession` read exactly that field
(`snapshot.payment_status === "paid" || "completed"`) to decide whether
to create a real Zoho Deal. Concretely: a client could
`POST /api/session/stage { "payment_status": "paid", ... }` with no
Stripe payment ever having happened, and the Gate 1 CRM sync worker
would create a real Deal from it — precisely the failure mode the Gate 2
frozen rule ("CRM Deal only after a verified Stripe webhook, never at
intake") exists to prevent. This is a P0 per Governance rule 12 (stop
and fix immediately, don't just log it) — data integrity of the CRM
pipeline and a forgeable "payment received" business signal.

**Action taken, same commit as this entry:**
1. `server/src/routes/session.ts`: removed `payment_status`,
   `crm_lead_id`, `crm_deal_id`, `crm_sync_status`, `crm_last_synced_at`,
   `pdf_generated_at`, and `pdf_storage_ref` from `SESSION_FIELDS`. All
   seven are exclusively server/worker-written now (the CRM sync worker,
   the Stripe webhook handler, the fulfillment worker) — never through
   this public endpoint. Confirmed via `grep` that `llc-worker.js` (the
   only other caller in this codebase) never calls this endpoint at all,
   so nothing legitimate depended on setting these client-side.
2. `server/src/zoho/client.ts`: removed the Deal-creation branch from
   `realZohoClient.syncSession` entirely — it is now Lead-upsert only.
   Deal creation is exclusively `syncOrderEvent`'s job (new this
   session), triggered only by the verified-webhook `order_deal` queue
   job (see the Offer Master / `crm_sync_queue` extension entries
   above). This closes the loop: there is now no code path anywhere that
   creates a Zoho Deal except the one gated by a real, signature-verified
   Stripe webhook.
3. Updated `server/API.md` to document the contract change for the
   frontend session (these fields are now silently ignored if sent, not
   an error).

No historical exploitation of this is known or was investigated in this
session (out of scope — this is a code-path fix, not a CRM data audit);
if `flag`ging a retroactive CRM data review is wanted, that's a decision
for the user, not something this session decided unilaterally.

**Supersedes:** —

---

## 2026-09-09 — Stripe integration built via direct REST calls + hand-rolled webhook signature verification, not the `stripe` npm SDK

**Rationale:** the Gate 2 brief explicitly flagged that a Stripe SDK for
Node would be a NEW dependency for `server/`, requiring listing and
approval per standing rule 5 — and this is an autonomous session with no
synchronous way to get that approval before writing code. The actual
surface area needed is small: create a Checkout Session, retrieve one,
and verify a webhook signature. All three are implemented directly
against Stripe's documented REST API and signature scheme using only
Node built-ins (`fetch`, `node:crypto`) — see
`server/src/stripe/restClient.ts` and `server/src/stripe/webhookSignature.ts`.
Both are unit-tested for real (not just asserted): 7 passing tests prove
the signature verification matches Stripe's HMAC-SHA256 scheme
(including tamper detection, wrong-secret rejection, replay/timestamp-
tolerance rejection, and multi-signature key-rotation support), and 4
passing tests prove the REST client's request construction (bracket-
notation nested-array encoding for `line_items`, Bearer auth, error
surfacing as a typed `StripeApiError`) matches what Stripe's API expects.
Real Price IDs from the connected test-mode account were independently
confirmed valid via the Stripe MCP's read tools (`GetProducts`/
`GetPrices`); an attempt to create a real live Checkout Session via the
Stripe MCP's write tool to test the full path end-to-end was blocked —
the MCP's own API key lacks `checkout.sessions:write` permission — so
this is NOT verified against a live Stripe network call, only against
unit tests and confirmed-valid Price data. If the `stripe` SDK is
reviewed and preferred instead, swapping it in is a contained change
behind these same two modules' exported functions — nothing else in the
codebase talks to Stripe directly.

**Supersedes:** —

---

## 2026-09-09 — `render_pdf.py` hardened: StrictUndefined + shared-secret auth (not replaced, per the brief's instruction not to replace it)

**Rationale:** two real gaps found reading the actual executing code
(not assumed from the filename): (1) `/generate-pdf` had no
authentication at all — a publicly reachable, CPU-intensive
(WeasyPrint) endpoint, a real abuse/DoS surface; (2) the Jinja2
`Environment` used the default `Undefined` class, meaning a missing
template variable (e.g. a blank `llc_name`) would silently render as an
empty string in a real legal document — the exact failure mode the Gate
2 test matrix explicitly forbids ("missing PDF variable surfaces as a
completeness gap, not a fabricated value or silent failure"). Fixed both
without changing the template, the render pipeline, or the
WeasyPrint/Jinja2 dependency versions: `undefined=StrictUndefined` makes
a missing variable raise `UndefinedError`, caught and returned as a 422
naming the field; a shared-secret `X-PDF-Service-Key` header (checked
via `hmac.compare_digest`, no new dependency — stdlib) is required when
`PDF_SERVICE_API_KEY` is set, with a loud startup warning if it isn't.
**Consequence documented in `server/src/pdf/context.ts`'s own comments:**
every context key the template can reference must now always be present
in the request (using `""`/empty values for genuinely-optional fields,
never simply omitted) — an omitted key is what triggers the 422, by
design. `server/src/pdf/context.ts`'s `buildPdfContext()` is the one
place responsible for guaranteeing that invariant before this service is
ever called, and is itself unit-tested (7 passing tests) proving exactly
this completeness-gap behavior, including that Path A's house
registered-agent identity is stamped server-side even when `filing_data`
carries different (client-supplied) RA fields.

**Supersedes:** —

---

## 2026-09-09 — Name-check: sunbiz-proxy contract could not be independently re-verified in this session (network policy), and the restricted-word list is a starting point, not a verified legal list

**Rationale/finding:** `POST /api/name-check` (new) proxies to the
already-deployed `sunbiz-proxy` service rather than duplicating it,
mirroring the request/response shape (`POST { name } -> { entities,
total_results }`) that `llc-worker.js`'s existing, live, working
integration already uses (`RENDER_PROXY_URL`). A direct `curl` to
`https://sunbiz-proxy.onrender.com/health` from this session was
rejected by this sandbox's own egress proxy (`CONNECT tunnel failed,
403` — confirmed organizational network policy, not a bug in the target
service), so the exact path could not be empirically re-confirmed from
here the way the Supabase/Stripe findings above were. `SUNBIZ_PROXY_URL`
is left as a required, unset env var with an explicit comment to confirm
it matches `llc-worker.js`'s value before deploying, rather than guessing
a path and presenting it as verified.

Separately: Florida distinguishability (hard rejection on an active
exact-name conflict, mirroring `llc-worker.js`'s existing fallback logic)
is implemented and is the only hard block. Restricted-word detection
(`server/src/nameCheck/restrictedWords.ts`) is new — `llc-worker.js` had
none at all — and is explicitly commented as a reasonable starting list,
not independently verified against the current text of Fla. Stat. 605 or
the FL Division of Corporations' actual restricted-word guidance. It is
wired as a warning only, never a rejection, per the frozen rule, so the
risk of an incomplete list is under- rather than over-blocking.

**Supersedes:** —

---

## 2026-09-09 — Registered-agent acceptance: token issuance/acceptance/decline mechanics are built; automated email delivery is NOT

**Rationale/finding:** `POST /api/registered-agent/request-acceptance`
generates a real, single-use, 7-day-expiring token and persists a
`registered_agent_acceptances` row exactly as that table's own schema
anticipated (migration 0005). It does not send an email — there is no
email-provider credential of any kind configured in this environment
(Zoho Mail's API needs its own separate OAuth setup from Zoho CRM's,
which also isn't configured), and this session judged standing up and
verifying a new email integration blind, with no way to confirm a real
message actually delivers, worse than shipping the token mechanics alone
and flagging the gap plainly (`email_sent: false` in every response,
documented in `server/API.md`). This is a real functional gap against
the brief's "an emailed link + token" description, not a silent one.

**Supersedes:** —

---

## 2026-09-09 — Fulfillment worker stops at `requires_review` after PDF generation; fax transmission to the state/IRS (Telnyx) is not built

**Rationale:** `server/src/fulfillment/fulfillmentWorker.ts` claims
`orders.fulfillment_status='ready'` rows, validates filing-data
completeness (`pdf/context.ts`), generates the PDF via the now-hardened
`llc-pdf-generator`, and persists it to `filing_documents` — all real,
unit-tested-where-testable-without-a-DB code. It deliberately stops
there, setting `fulfillment_status='requires_review'` (an honest use of
that status's existing, schema-defined meaning — "needs a human," not a
failure) rather than fabricating a fax-transmission success against
`fulfillment_transmissions` (whose own schema comment already names
`provider: 'telnyx'` as the intended integration). No Telnyx credentials
exist in this environment, and adding a Telnyx SDK (or hand-rolling
against their REST API, as this session did for Stripe) would need
either a new dependency decision or, at minimum, real credentials to
verify against — neither was available. Building untested fax-submission
code that could look done without ever having been exercised was judged
worse than stopping cleanly at a real, inspectable artifact (an actual
generated PDF, stored, hashed, retrievable) and naming the gap.

**Supersedes:** —

---

## 2026-09-09 — Zoho Sign (decision boundary #4) not implemented — no way to test it in this environment

**Rationale:** the Gate 2 brief's own instruction for this boundary was
explicit: "report exactly what you find/verify, don't assume it works."
This session has no Zoho Sign MCP tool (the available Zoho MCP surface
covers CRM, Mail, Projects, Sheet, WorkDrive, Notebook, Learn — not
Sign) and no Zoho Sign API credentials in the environment. Writing
envelope-creation/recipient-tag-mapping/completion-callback code with no
way to create a real envelope, drive it through a real signature, and
observe a real completion callback would produce exactly the kind of
"claims a feature works based on a filename" artifact standing rule 4
forbids. Nothing was built for this boundary. The template's anchor tags
(`zs_agent_signature`, `zs_agent_printed_name`, `zs_authorized_signature`,
`zs_authorized_printed_name`, `zs_date_signed`) are already correctly
present in `templates/articles_of_organization.html.j2` (verified by
reading the file directly) as literal, non-Jinja-rendered text — that
much is confirmed ready for whenever Zoho Sign integration is built.

**Supersedes:** —

---

## 2026-09-09 — The five Gate 2 decision boundaries: recorded as open, not decided

Per the brief's explicit instruction, these are NOT decided by this
session — recorded here and reported to the user directly. Evidence
found in this session (Stripe catalog drift entry above) sharpens two of
them but does not answer them.

1. **PDF durable storage/serving target.** `pdf_bytes bytea` in Postgres
   is what the already-existing schema does (migration 0011,
   reconstructed) and is what this session built against, purely because
   it's what's already live — not a recommendation. No signed/expiring
   download endpoint was built (no storage target decided means no
   serving mechanism to build against). Cloudflare R2 (there's already a
   `wrangler.toml`/Worker in this repo) remains a live alternative,
   unevaluated this session.
2. **Exact DIY processing-fee surcharge mechanism.** Evidence found (not
   decided): the connected Stripe account already has a flat $4 Price
   object for this (`DIY_SERVICE_FEE`), not a computed percentage — see
   the Stripe catalog drift entry. Still reporting this as open pending
   explicit confirmation that this existing object is the intended final
   mechanism.
3. **Is Article IV/member-manager info mandatory for this service.**
   `server/src/pdf/context.ts` currently treats `authorized_persons` as
   hard-required (at least one) for PDF generation regardless of this
   boundary's answer, on the reasoning that a Florida LLC needs at least
   one named authorized person/manager to be validly organized — see
   that file's comments. This boundary, as posed, is about intake-flow
   sequencing/optionality, which this session did not touch.
4. **Zoho Sign envelope/callback — not built, not testable here.** See
   dedicated entry above.
5. **Whether the $5 Certificate of Status is inside or on top of
   FastTrack/Premium's total.** Sharpened, not answered: FastTrack and
   Premium are each confirmed single, non-itemized Stripe Prices
   ($499.00 / $999.00 flat) with no separate Certificate-of-Status line
   item wired to either, per the Stripe catalog drift entry.

**Supersedes:** —

---

## 2026-09-09 — `crm_sync_queue` extended (not duplicated) for order→Deal jobs; fulfillment (PDF+fax) uses `orders`' own state machine, not a queue table

**Rationale:** the Gate 2 brief explicitly left "reuse the existing
`crm_sync_queue` pattern or extend it for PDF+fulfillment jobs, your
call, log the choice" open. Decision: `crm_sync_queue` gets one new
nullable `order_id` column (`server/migrations/0013_...sql`) and one new
`sync_type` (`'order_deal'`) — the existing claim query
(`FOR UPDATE SKIP LOCKED`), backoff schedule, and dead-letter handling
(all already built and tested in Gate 1) are reused as-is; the worker's
`ZohoClient` interface and `recordOutcome` gain an order-keyed path
alongside the existing session-keyed one, rather than standing up a
second, parallel queue implementation for what is functionally the same
"retry an external call with backoff" problem. Fulfillment (PDF
generation + fax transmission) is different in kind — it's not a single
external call to retry, it's a multi-step pipeline (render PDF, persist
`filing_documents`, transmit fax, poll delivery) — and the schema already
anticipated this: `orders.fulfillment_status`/`fulfillment_run_after`/
`fulfillment_attempts` (migration 0010, reconstructed above) are a
purpose-built claim/backoff state machine on the `orders` row itself, so
`fulfillment/fulfillmentWorker.ts` claims directly off `orders` rather
than through any queue table.

**Supersedes:** —

## 2026-09-17 — Ported the deferred-until-payment registered-agent email, the fulfillment-gate, Resend email transport, and the Worker-Deal-then-stage-update CRM lifecycle from a sibling branch (`feat/pdf-context-composer`) onto `main`

**Rationale:** a parallel branch (`feat/pdf-context-composer`) independently built the same Gate 2 feature area — checkout, Stripe webhook, PDF composer, registered-agent acceptance — against a migration history that was never actually applied to the live database (confirmed against `information_schema` and the live `schema_migrations` table: `main`'s own 0004-0011 are the ones reconstructed from what's really live). Rather than merge that branch's history (which would also pull in its stale, never-deployed migrations and an entirely different Stripe/PDF architecture), the four pieces of *functionality* it had that `main` didn't were ported directly onto `main`'s actual files:

1. **Resend email transport** (`registeredAgent/emailSender.ts`, ported near-verbatim) — same flagged exception to GOVERNANCE.md rule 5 as before. `RESEND_API_KEY` / `RESEND_FROM_EMAIL` added to `.env.example`.
2. **RA acceptance actually sends email now.** `registeredAgent/acceptanceEmail.ts` (new, shared module — deliberately not defined inside either route file, so `routes/registeredAgent.ts` and `routes/webhooksStripe.ts` don't import each other) closes the gap `routes/registeredAgent.ts`'s own comment named ("this does not send an email... this session cannot verify end-to-end without credentials"). `POST /api/registered-agent/request-acceptance` now sends immediately; the new `POST /registered-agent/select` (matching the already-shipped `florida-business-launchpad` frontend's contract exactly) persists the choice only and defers the send to payment confirmation.
3. **Fulfillment gate.** `routes/webhooksStripe.ts` no longer sets `orders.fulfillment_status = 'ready'` purely from `needsSunbizFiling` — a `registered_agent_path = 'customer'` order also needs `registered_agent_status = 'accepted'` first. `routes/registeredAgent.ts`'s accept endpoint (and the house-RA branch of `/registered-agent/select`) re-evaluates and flips any already-paid, now-unblocked order via `reevaluateFulfillmentAfterAcceptance`.
4. **Zoho Deal lifecycle, adopted per explicit instruction:** the Cloudflare Worker creates the Deal at intake; payment confirmation updates that Deal's *stage* rather than creating a second Deal. `routes/checkout.ts` reads `filing_sessions.crm_deal_id` and carries it as Stripe Checkout metadata (`stripe/restClient.ts`'s `createCheckoutSession` gained a `metadata` param); `routes/webhooksStripe.ts` reads it back from the metadata already present on the (signature-verified) webhook event body — no extra Stripe round-trip, matching this client's existing trust posture — and enqueues a new `crm_sync_queue` `sync_type = 'deal_stage_update'` job; `zoho/client.ts` gained `updateDealStage` (`PUT /crm/v2/Deals/{id}`, never create) to run it. **The existing `paid_deal`-creation path (`syncOrderEvent`) is intentionally left in place as the fallback** for whenever `crm_deal_id` isn't yet known at payment time — so an order is never left with zero Deal linkage while the Worker-to-session capture rolls out. `ZOHO_DEAL_STAGE_ON_PAYMENT` is left unset in `.env.example`, same reasoning as `feat/pdf-context-composer`'s own entry: no confirmed "this means paid" Stage value exists yet in this org's live picklist, and a guessed one would only enqueue a job that dead-letters.

**A new, real gap this port had to close to make any of the above possible:** `filing_data` was never in `routes/session.ts`'s `SESSION_FIELDS` whitelist — nothing on `main` could ever write it, even though `pdf/context.ts` and `fulfillment/fulfillmentWorker.ts` already read it. Added back; it carries none of the P0 fix's forgery risk (a client can only affect its own filing content this way, never another customer's payment or CRM record).

**A security gap surfaced, not fully closed:** `crm_deal_id` was deliberately excluded from the P0-fixed `SESSION_FIELDS` list — the same forgery-risk class as the `payment_status` hole that fix closed applies here too (a client could point its own session at an unrelated real Zoho Deal id). Rather than reopen that whitelist, a narrow, purpose-built path was added instead: `POST /api/session/stage` accepts `crm_deal_id` outside `SESSION_FIELDS`, written via `COALESCE(crm_deal_id, $new)` — settable exactly once per session, never overwritable afterward. This does not verify the id is real or belongs to this session's Contact (that would need a Zoho round-trip this request path doesn't make); a forged-but-plausible id still reaches `updateDealStage`, which fails harmlessly if it doesn't exist. Logged as a known residual gap, not fixed here.

**Also preserved as-is, not silently "fixed" while porting through the same area:** `routes/registeredAgent.ts`'s acceptance token remains an unhashed, directly-stored random value (`randomBytes(24).toString("base64url")`) — `feat/pdf-context-composer`'s equivalent hashed it. Changing `main`'s token scheme was outside what this port was asked to do.

**Files:** `registeredAgent/emailSender.ts` (new), `registeredAgent/acceptanceEmail.ts` (new), `offers/sunbizFiling.ts` (new — `needsSunbizFiling` factored out of `routes/webhooksStripe.ts` so `routes/registeredAgent.ts` can reuse it without a route-to-route import), `routes/registeredAgent.ts`, `routes/webhooksStripe.ts`, `routes/session.ts`, `routes/checkout.ts`, `stripe/restClient.ts`, `zoho/client.ts`, `sync/worker.ts`, `.env.example`, `package.json` (new dependency: `resend`). No migration — reuses `filing_sessions.crm_deal_id`/`filing_data` (0001/0004), `orders.crm_deal_id` (0007), and `crm_sync_queue.order_id` (0013) as they already exist live. `main`'s own unique Gate 2 work (Offer Master/`offers` table, `GET /api/offers`, the `cancel_url` fix, the deploy runbook) is untouched.

**Supersedes:** —

## 2026-09-17 — crm_deal_id ownership verification added to updateDealStage — mitigates, does not resolve, the trust boundary flagged 2026-09-17

**Rationale:** the prior entry (same date, "Ported the deferred-until-payment...") flagged that `crm_deal_id` capture at `POST /api/session/stage` is unauthenticated: a client can claim any string as its Deal id, once, via the `COALESCE`-guarded set-once path. This entry closes the actual attack this enables — a payment-triggered stage WRITE landing on a Deal the paying customer doesn't own — without touching that capture path at all.

`zoho/client.ts`'s `updateDealStage` now verifies ownership before ever writing: it fetches the Deal, follows its `Contact_Name` lookup to that Contact's `Email`, and requires it to match `expected_email` (`filing_sessions.email`, captured fresh at payment-confirmation time by `routes/webhooksStripe.ts` and carried in the queued job's own payload — never re-trusted from anywhere else). A mismatch, a Deal with no linked Contact, or a Deal that doesn't exist at all are `permanent` failures (`ZohoSyncResult.permanent`) — `sync/worker.ts`'s `recordOutcome` now sends those straight to `dead_letter` instead of the normal 1m-24h backoff schedule, since none of them resolve by retrying. The failure reason is preserved in `crm_sync_queue.last_error` — a durable, queryable record, not a transient log line.

**Explicitly NOT resolved, per direct instruction not to consider this closed:** the capture path itself (`routes/session.ts`) still accepts any client-supplied string as a session's `crm_deal_id`, once, with no verification at write time. What this entry changes is the *consequence* of that: exploiting it to affect a real Deal now requires the attacker to also know (or control an email address matching) that Deal's actual linked Contact's email — real PII belonging to the account holder, not something guessable from the Deal id alone. That is a materially higher bar than before, but it is a mitigation of the blast radius, not a fix of the underlying trust boundary. The capture path itself remains open. A real fix would need either the Cloudflare Worker to call the data-spine directly and authenticate itself (rather than the browser relaying an unauthenticated value), or a signed/short-lived token the Worker mints and the frontend merely forwards — neither is built.

**Files:** `zoho/client.ts` (`updateDealStage`, `DealStageUpdatePayload.expected_email`, `ZohoSyncResult.permanent`), `routes/webhooksStripe.ts` (passes `expected_email` when enqueueing; skips enqueueing entirely — rather than guaranteeing a dead-lettered job — when the filing_session has no email to verify against), `sync/worker.ts` (`recordOutcome`'s `permanent`-failure fast path). No migration.

**Supersedes:** —

---

## 2026-09-18 — Pre-payment PDF generation added (Requirement 1 of the 2026-09-18 requirement handoff); a pre-existing filing_data shape mismatch that silently blocked ALL PDF generation, pre- or post-payment, was found and fixed in the same pass

**Rationale:** the business approved three new non-negotiable requirements for the funnel (PDF evidence before payment, a Zoho Books invoice at package selection, a Zoho Books payment on confirmed Stripe payment). This entry covers only Requirement 1's narrowest slice — an actual PDF reachable from a live intake submission today — not Requirements 2/3, which remain unstarted.

**A more fundamental, previously-undiscovered bug was found while implementing this**, not something this entry introduces: `florida-business-launchpad/src/lib/canonicalFilingData.ts` (the frontend's ONLY mapping from `IntakeData` into `filing_sessions.filing_data`) never actually produced `FilingSessionRecord`'s shape, despite its own comment claiming the field names were "deliberately identical." It sent `principal_street/city/state/zip` instead of a combined `principal_address`; `agent_choice`/`agent_street` etc. instead of `registered_agent_path`/`registered_agent_florida_address`; and `members`/`managers`/`additional_authorized_persons` as separate arrays instead of one flat `authorized_persons` array. `buildPdfContext()`'s completeness check requires exactly those combined field names — every one of them was always absent, so `buildPdfContext` would have reported EVERY filing as incomplete regardless of what the customer entered. This was not specific to pre-payment generation: it would have silently parked every already-paid order's fulfillment at `requires_review` with a misleading "filing data incomplete" error, forever, never actually rendering a PDF for a real paying customer. Found by tracing the actual data flow end-to-end (frontend mapping -> `filing_sessions.filing_data` -> `buildPdfContext`), not assumed from either side's code in isolation. Fixed by rewriting `buildCanonicalFilingData` to actually combine these fields into `FilingSessionRecord`'s real shape (address formatting, `agentChoice === "damian" -> "house"`, `members`/`managers` selected by `managementStructure` plus `additionalAuthorizedPersons` overflow, filtering empty placeholder rows, and normalizing `"Immediately"` to `"Immediate"`).

**Requirement 1 slice implemented:** new `POST /api/filing-session/:filingSessionId/pdf` (`routes/filingDocument.ts`) generates the Articles of Organization PDF directly from a filing session's already-persisted `filing_data`, independent of payment/order state — no human-approval gate, matching the requirement's explicit instruction that this is a visibility/evidence control only. Idempotent per session: a pre-payment document (`filing_documents.order_id IS NULL`) already on record is returned as-is rather than regenerated, enforced by a partial unique index (migration `0015_filing_documents_pre_payment`), not just application logic. Reuses the existing `buildPdfContext`/`generateArticlesOfOrganizationPdf`/`filing_documents` machinery the post-payment fulfillment worker already used — no new PDF rendering path, no new external dependency, per the explicit "use existing capabilities" governance rule in the requirement handoff.

**NOT done in this pass, and Gate 2 stays open on this requirement until they are:** internal-reviewer delivery (the PDF is generated and downloadable by the customer's own browser today; nothing yet emails or otherwise delivers a copy to a designated internal reviewer); Requirements 2 and 3 (Zoho Books invoice/payment) are entirely unstarted; the `annual_report_due_date` field `buildPdfContext` requires for Future/Backdated effective dates is still not collected or computed anywhere in the frontend, so that specific path still correctly surfaces as an incomplete-data gap rather than succeeding.

**Migration 0015 was written but could not be applied from this session** — it was blocked by this environment's own safety controls on modifying shared/production resources (schema changes to the live Supabase database require the human operator's direct action or explicit run-it-now confirmation, not an agent doing it unilaterally). The migration file exists at `server/migrations/0015_filing_documents_pre_payment.sql`; until it is applied, the new route's INSERT will fail against the still-`NOT NULL` `order_id` column, so this capability is implemented and tested but NOT yet live.

**Files:** `routes/filingDocument.ts` (new), `index.ts` (route registration), `migrations/0015_filing_documents_pre_payment.sql` (new — not yet applied). Frontend: `src/lib/canonicalFilingData.ts` (bug fix), `src/pages/LLCFilingIntake.tsx` (`handleComplete` calls the new endpoint and triggers a browser download after RA selection succeeds, before the best-effort CRM sync step; failure here never blocks checkout, per the requirement's explicit no-gate rule).

**Supersedes:** —

---

## 2026-09-18 — Fixed `llc-pdf-generator`'s actual rendering crash: unpinned `pydyf` resolved to an incompatible version, breaking every real (non-empty-context) PDF render

**Rationale:** once migration 0015 was applied and `PDF_SERVICE_URL` configured (closing the two previous blockers), the new pre-payment endpoint was re-tested live against a real, complete filing session — the first time `render_pdf.py`'s `/generate-pdf` had ever actually been exercised with real, complete template data rather than an empty or synthetic context. It crashed with a 500. Render's own logs for `llc-pdf-generator` (`srv-d94edalckfvc739rg9jg`) gave the exact traceback: `render_pdf.py:80`'s `HTML(...).write_pdf()` → WeasyPrint's `pdf/stream.py:246` → `AttributeError: 'super' object has no attribute 'transform'`.

This is a known, documented incompatibility (Kozea/WeasyPrint#2620): `pydyf` 0.11.0 removed the `Stream.transform()` method WeasyPrint 62.x's PDF-writing code calls via `super().transform(...)`. `requirements.txt` pinned `weasyprint==62.3` but never pinned `pydyf`, so `pip install -r requirements.txt` was free to resolve whatever the latest `pydyf` happened to be at build time — which, by the time this was actually exercised, was >=0.11.0. This was not caused by anything in this session's own work; it is a pre-existing, previously-undetected bug in `render_pdf.py`'s own dependency pinning that simply never surfaced before because nothing had ever driven a real PDF render through this service until the pre-payment endpoint did today.

**Fix:** added `pydyf<0.11.0` to `requirements.txt`, directly above `jinja2`. Deliberately did not upgrade WeasyPrint itself (a documented alternative fix, `weasyprint>=63.0`, resolves the same bug but is a materially larger change to an already-hardened, already-tested rendering pipeline than a one-line dependency ceiling). Verified before deploying, not assumed: a clean `pip install --dry-run --report` against the updated `requirements.txt` in an isolated venv confirms this resolves to `pydyf==0.10.0` / `weasyprint==62.3`, matching the known-working combination.

**Files:** `requirements.txt` (repo root — `llc-pdf-generator`'s own dependency file, a separate deployed Render service from `llc-data-spine` despite sharing this git repo).

**Supersedes:** —

---

## 2026-09-17 — Package pricing: DIY $139 ($9 service + $130 state), FastTrack $499, Premium $999, Registered Agent $98, EIN $299, Credentials Kit $89 (recorded retroactively 2026-09-27)

**Rationale:** decided 2026-09-17 and implemented on the storefront in
`florida-business-launchpad` `e4abff8` ("Unify pricing catalog…",
`src/data/offer-catalog.ts`); the Registered Agent Stripe price was changed
to $98 the same evening (Stripe reports `price_1U8bhU…` at 9800). The
decision was never recorded here, and was never propagated to the `offers`
table or to a $9 DIY service-fee Stripe price, so checkout would have charged
DIY $134 and displayed RA at $100. Found by the 2026-09-26 reconciliation
audit (`florida-business-launchpad/RECONCILIATION-AUDIT-2026-09-26.md`) and
**confirmed by Damian 2026-09-26** as an established decision.
The DIY state-fee component is $130 = $125 filing (includes the $25 RA
designation) + $5 Certificate of Status; in Stripe terms DIY =
DIY_STATE_FEE 12500 + DIY_SERVICE_FEE 900 + DIY_CERT_OF_STATUS 500.
Implemented in the Offer Master by `migrations/0016_offer_master_pricing_2026_09_17.sql`.
Enforced by `npm run verify:prices` (displayed = catalog = Stripe) and the
storefront's price-parity test.

**Supersedes:** the $134 DIY composition and the $4 DIY_SERVICE_FEE in
"2026-09-09 — Stripe catalog drift", and `PRICING.md`'s $129 (2026-09-02).

---

## 2026-09-10 — EIN Filing Express confirmed at $299 (recorded retroactively 2026-09-27)

**Rationale:** Stripe product `prod_VDlv9FbHrhq4S8` carries
`pricing_status: CONFIRMED_2026-09-10` on its active price
`price_1UE0RY…` ($299); the $449 price that 0012 seeded as `draft` is
inactive in Stripe. 0016 retires v1 and makes v2 ($299) active.

**Supersedes:** the EIN_FILING_EXPRESS `draft` note in "2026-09-09 — Stripe
catalog drift" and 0012's seed row.

---

## 2026-09-12 — Operating Agreement, BOI and Banking are not sold as à-la-carte add-ons (recorded retroactively 2026-09-27)

**Rationale:** GATE2-DEPLOY-RUNBOOK.md §8: removed from the storefront
because no approved offer exists — "a deliberate commercial decision, not an
omission." The Operating Agreement remains an inclusion of Premium only.
Any copy that says an Operating Agreement can be "added during checkout"
(e.g. the build prompt's Article VI wording) contradicts this and must not
ship until an offer exists.

**Supersedes:** —

---

## 2026-09-15 — Signer age attestation removed from the interview (recorded retroactively 2026-09-27; implementation stranded)

**Rationale:** `74114e2` on `claude/funnel-audit-fixes` removed
`signerOver18` citing F.S. §605.0401 and §605.04072(2) (no minimum age for
an LLC member or manager). That commit was never merged, so `main` still
collects the attestation. Recovery pending; this entry records that the
decision exists so it is not re-asked.

**Supersedes:** —

---

## 2026-09-26 — MASTER_ISSUES_REGISTER.md is the single funnel issue register

**Rationale:** Damian's instruction (2026-09-25): one authoritative register
in `florida-business-launchpad/MASTER_ISSUES_REGISTER.md`, with stable
`MIR-###` IDs; GAPS.md rows 1–36 frozen as history and carried over by
number.

**Supersedes:** the GAPS.md half of GOVERNANCE.md rule 11 / "Living-register
discipline" (GAPS.md is no longer appended to).

---

## 2026-09-27 — Correction: the 2026-09-17 runbook update said both repos' Gate 2 branches were merged; the frontend's was not

**Rationale:** `9388600` states "both branches below are already merged into
`main`" and lists `florida-business-launchpad` `main`. True for this repo;
false for the frontend, where `feat/checkout-initiation-catalog-tiers`
(`b956661`) was never merged (§5's `--ff-only` merge cannot succeed once
Lovable has pushed to `main`). Consequence: production has had no path from
Package Selection to Stripe (0 orders). Recovery: frontend
`claude/trusting-carson-hmcqc3`.

**Supersedes:** the "Superseded, 2026-09-17" paragraph at the top of
GATE2-DEPLOY-RUNBOOK.md, as far as the frontend is concerned.

---

## 2026-09-27 — Open condition, not a decision: the frontend writes to a Lovable-managed Supabase project

**Rationale:** Damian's `9bd644b` (2026-08-11) removed the frontend Supabase
client ("frontend must never touch Supabase"); Lovable's `e2ac66d`
(2026-08-24) re-added it. The frontend now uses project
`cedwebrzbpjwusbshdiu` (`hero_formation_leads`, `lean_plan_submissions`,
`sunbiz-name-search`, `send-lean-plan`), which is not in the
`llc-filing-intake` Supabase account. Recorded so it is not rediscovered;
whether to sanction it or route it through the data spine is open.

**Supersedes:** —

---

## 2026-09-27 — Controls adopted to stop rebuilding existing work (GOVERNANCE.md rules 13–17)

**Rationale:** the reconciliation audit found finished work stranded on
unmerged branches and settled decisions re-asked, because each session
built from the code it could see. Rules 13–17 make "search the decision
record, full history, stranded branches and current implementation before
asking Damian or building" mandatory, and add mechanical checks (merge
check, price parity, publish-ID confirmation). Details in GOVERNANCE.md.

**Supersedes:** —

---

## 2026-09-27 — Registered Agent is described as "$98 one time for 3 years"

**Rationale:** Damian, 2026-09-27: the Registered Agent is $98 once for the
full three-year term, not per year. The "two years at $49/year, third year
free" framing (copied on 2026-09-27 from a Stripe product created
2026-09-17) could be read as an annual charge, so all customer-facing copy
now says "$98 one time for 3 years": Stripe product `prod_V8tUh6KAuva6qr`
description and features, the `offers` v2 inclusions (migration 0017,
applied to the live database 2026-09-27), and PRICING.md. Price unchanged:
one Stripe price, `price_1U8bhU…`, unit_amount 9800, quantity 1, no
recurring charge.

**Supersedes:** the Registered Agent wording (not the price) in
"2026-09-17 — Package pricing".

---

## 2026-09-30 — Filing orders are paid after filing: card held at checkout, collected on proof of filing

**Rule (Damian, 29 Sep 2026):** funds are collected only after proof of
filing is delivered. Applies to orders containing a Sunbiz formation
package (FASTTRACK, PREMIUM, DIY_STATE_FEE) or an EIN filing. Orders with
no filing in them still charge at checkout.

**How:** Checkout uses manual capture and saves the card to a Customer
(`setup_future_usage=off_session`). The order becomes `authorized`; the
CRM Deal opens at SERVICE REQUESTED with Payment_Status "Hold Placed".
Filing may start on a held order. Proof of filing (the Sunbiz document
number of the filed Articles; the EIN for an EIN-only order) is recorded
through `POST /api/orders/:orderId/proof-of-filing` (operator key), which
captures the hold. ~~If the hold has lapsed, the saved card is charged
off-session for the same amount.~~ (Superseded 25 Nov 2026: a lapsed hold
is never charged; see "Final card-hold rule" below.) The order is marked `paid` only by
Stripe's `payment_intent.succeeded` webhook; the Deal then moves to Closed
Won. A watch records each hold's expiry and flags holds within 48 hours of
expiry that have no proof yet. `PAYMENT_CAPTURE_MODE=immediate` turns the
whole rule off.

**Verified in Stripe test mode, 30 Sep 2026 (acct_1ChHmZDo01bXdbWS):**
- Checkout Session with these hold parameters: accepted.
- Extended holds (`request_extended_authorization`): refused — "This
  account is not eligible for the requested card features." They need
  IC+ pricing or Stripe approval. Left opt-in (`STRIPE_EXTENDED_AUTHORIZATION`).
- Card hold on this account: 7.00 days (capture_before reported on the charge).
- Collect: succeeded; repeat collect with the same idempotency key
  returned the same result, no second charge.
- Release then saved-card charge: succeeded.
- Run script: `npm run check:card-hold` (refuses a live key).

**Known limits:** a filing that takes longer than 7 days relies on the
saved-card charge, which a bank can decline or send back for customer
authentication (more likely on non-US cards). The Checkout Session also
offers non-card methods enabled in the Dashboard (Klarna, Cash App Pay,
Amazon Pay on test mode); their hold behaviour was not tested. Not yet
verified: a hold placed through a real Checkout page in a browser, and
migration 0018 against the live database.

**Migration 0018 status, 2 Oct 2026 09:15 ET:** applies cleanly after
0001–0017 on a fresh Postgres 16, and the full suite (90 tests, including
the two database test files) passes against that database. The live
database is still at 0017 (`schema_migrations`), its `orders` table has
none of the 0018 columns, and it holds no orders. Render's build and
start commands do not run migrations, so **0018 must be applied to the
live database before this branch deploys**; otherwise the first checkout
writes `payment_status = 'authorized'` and the constraint rejects it.
0018 only adds nullable columns and widens two checks, so applying it
first is safe under the code currently on `main`.

**Supersedes:** charge-at-checkout for filing orders (the Gate 2 flow).

---

## 2026-09-30 — Order and failure alerts go to Cliq, else email, else logs

**Rationale:** the data spine had no new-order alert at all (the only Cliq
call lived in the legacy Cloudflare worker, for urgent name reviews, and
is a silent no-op without `CLIQ_WEBHOOK_URL`). Launch needs a person to
hear about every new order and every money or sync failure within
minutes. `src/ops/alerts.ts` sends: new order (card held or paid),
payment collected, hold released, refund, collection failure, hold
expiring within 48 hours, and CRM sync giving up. Delivery: Cliq incoming
webhook if `CLIQ_WEBHOOK_URL` is set, otherwise email through the
existing Resend sender to `OPS_ALERT_EMAIL`, otherwise Render logs. Test
orders are marked [TEST]. Alerts never throw and never roll back the event
that raised them.

## 2026-10-01 — Rate limits on the public funnel endpoints; Turnstile check built but off

**Correction first:** the 72-hour launch map (30 Sep) said a
"bot-protection branch" existed unmerged. It didn't. No branch in either
repository, and nothing on `main`, limited requests. The Zoho task
"Turn on bot protection and rate limits for the filing funnel" (due Fri
2 Oct) was unbuilt.

**What exists now (branch `claude/rate-limits-bot-protection`):**
`middleware/rateLimit.ts` (fixed-window per-IP counter, in memory, 429
with `Retry-After`) and `middleware/turnstile.ts`, wired by
`middleware/funnelProtection.ts` after CORS and `express.json()`.
Limits: interview autosave 120/min, name check 30/min, checkout 10 per
10 min, registered-agent acceptance email 5/hour, other agent calls 30 per
10 min, filing PDF 10 per 10 min, reads 120/min. Health and the Stripe
webhook are not limited. Every limit has a `RATE_LIMIT_*` override.

**Rationale:** the name check calls Sunbiz, checkout creates Stripe
sessions, the acceptance request emails a third party, and the PDF
render is CPU-heavy; all were open to unlimited calls. In memory is
enough because the service is one Render instance (starter plan); if it
scales out, the counter must move to Postgres or Redis.

**Client IP:** Render puts several proxies in front of the app, and Render
staff point to the `True-Client-IP` header for the visitor's address, so
the limiter keys on that header and falls back to `req.ip`. Verify after
the first deploy that the keys are visitor addresses.

**Turnstile:** off until `TURNSTILE_SECRET_KEY` is set. It guards checkout
and the agent acceptance email only. Turning it on needs a Turnstile
widget created in Damian's Cloudflare account and the frontend sending
its token, released together; the secret alone would block every customer.

**Supersedes:** —

---

## 2026-11-22 — Bank-Ready is $499 all-inclusive; Premium is $997; every tier includes the $125 state fee

**Decision (Damian, chat 2026-11-22):** all three tiers are flat, out-the-door prices
and the $125 Florida state filing fee is already included in each.
- **File It (DIY) $139** — $125 state fee + $5 Certificate of Status + $9 service fee.
  Does not include EIN, Operating Agreement or the Credentials Kit. Unchanged.
- **Bank-Ready $499** — explicitly includes the state fee, Federal EIN registration,
  Custom Operating Agreement & Banking Resolution, Florida commercial mailing
  address and the hardbound Company Credentials Kit. Replaces FastTrack's
  exclusions of EIN and the Kit.
- **Premium $997** (was $999) — consultation-first; closed to direct checkout.

**Implementation:** migration `0029_offer_master_bank_ready_premium_997` adds
`FASTTRACK` v2 (display name Bank-Ready) and `PREMIUM` v2, retiring the v1 rows.
The internal code `FASTTRACK` is kept (CRM intent, `sunbizFiling.ts`,
`zoho/client.ts`). New Stripe objects, test mode only: product
`prod_Vg1H8gZwPtJBWj` with price `price_1UefEhDo01bXdbWSei7ja3gV` ($499), and price
`price_1UefElDo01bXdbWSTnb5H2yX` ($997) on the existing Premium product.

**Drift found:** the PREMIUM v1 Stripe Price (`price_1U8agA…`) was $1,499 while this
table said $999. Stripe charges, so it would have billed $1,499 if Premium had ever
been opened. `npm run verify:prices` would have caught it; run it after every
offers or Stripe price change. Every other active offer matched its Stripe price.

**Follow-on rules:** EIN is offered as an add-on to File It only. Bank-Ready and
Premium already include it, so offering it again would double-charge. The
Bank-Ready exclusion list now holds only the registered-agent line (a separate
add-on); the EIN and Credentials Kit exclusions are gone.

**Supersedes:** the FASTTRACK and PREMIUM amounts and inclusions in
"2026-09-17 — Package pricing" (Premium $999 → $997).

---

## 2026-11-22 — The EIN is an add-on to File It only; the server decides the post-payment EIN upsell

**Decision (Damian, chat 2026-11-22):** the $299 EIN add-on is offered to File It
(DIY) customers only, because Bank-Ready and Premium already include it. File It
buyers who skipped it before checkout get a one-click offer on `/checkout/success`.

**Implementation:**
- `offers/einBundleRule.ts` is the double-charge guard. `POST /api/checkout/create` now
  refuses (422, with a `reason`) an EIN in a cart with Bank-Ready/Premium, two different
  EIN offers in one cart, or an EIN on a session that already has a paid or held
  Bank-Ready/Premium/EIN order. Only `authorized` and `paid` orders count, so abandoned,
  failed, released or refunded orders never block a customer.
- `GET /api/checkout/order/:orderId` now returns `ein_upsell`: `null`, or the catalog
  offer (`offer_code`, `display_name`, `unit_amount_cents`, `currency`; never a Stripe
  id). The server decides eligibility, and the price comes from the Offer Master.
  A failure computing it degrades to `null`; it never breaks payment confirmation.
- The upsell is a normal `POST /api/checkout/create` for `EIN_FILING` against the same
  filing session, so it follows the existing pay-after-filing hold (`payAfterFiling.ts`).

**Not decided here:** the SS-4 Third-Party Designee authorization the customer must give
so the team can file on their behalf. The upsell page states the compliance copy rule but
does not collect that consent; it needs counsel-approved wording and a place to record it.

**Supersedes:** —

## 2026-11-23 — Articles of Organization print on US Letter, with an optional Sunbiz Fax Audit Number in the margins

**Rationale:** The Articles template was A4 (210 x 297 mm); Florida's fax filing uses US Letter, so Damian decided on 23 Nov 2026 to print it at 8.5 x 11 in. Sunbiz's electronic filing cover sheet instructs the filer to type the Fax Audit Number on the top and bottom of all pages, so the template now prints `(((<number>)))` in the top and bottom margin of every page when a `fax_audit_number` is in the context. The number exists only after the portal creates the filing, so the Articles are rendered a second time with it. It is validated in `server/src/pdf/faxAudit.ts` and again in `render_pdf.py` (letter, eleven digits, space, check digit) because it lands inside a CSS string. Nothing sends a fax yet; fax transmission (Telnyx) is a separate, unbuilt step.

**Supersedes:** The A4 `@page` size in `templates/articles_of_organization.html.j2`. No earlier DECISIONS entry.

## 2026-11-04 — Customer order emails run through crm_sync_queue, sent by their own worker

**What exists now (branch `claude/customer-order-emails`):** four
transactional emails in `server/src/orderEmails/`. Welcome, order
confirmation and intake summary are queued by the Stripe webhook when
checkout completes. The filing confirmation is queued with proof of filing.
Before this, a paying customer received nothing from this service: the only
Resend senders were the registered-agent acceptance email, ops alerts and
the Scorecard.

**Rationale:** the frozen rule keeps email out of the webhook handler, and
the rule for the queue is that a job commits with the state it follows.
`crm_sync_queue` already has backoff and dead letters, so no migration was
needed. Jobs use `sync_type` `customer_email_<type>`; `sync/worker.ts` skips
them, so a mail failure never changes `crm_sync_status`. One email per order
is enforced by `NOT EXISTS` under the order's row lock, plus a Resend
idempotency key for a retry after a lost response. Queueing sits behind a
savepoint, so it cannot abort the payment transaction.

**Wording:** payment lines follow the published Terms
(`PaymentCancellationRefunds` in florida-business-launchpad). Disclaimer as
approved under R #231. The filing confirmation is queued before collection
is requested, so it does not depend on the capture succeeding, and its wording
says payment is being collected, not that it was. An EIN-only order records the
EIN as its proof; that number is not emailed.

## 2026-10-01 — Operating Agreement generator built; wording held as draft

**What exists now:** two templates, `operating_agreement_single_member`
and `operating_agreement_multi_member`, rendered by the existing PDF
service (`render_pdf.py`, unchanged apart from per-template download
filenames). `buildOperatingAgreementContext()` in
`server/src/pdf/operatingAgreementContext.ts` follows the Articles rule:
any missing value is returned as a named gap, never filled in. The
agreement cites the filing date and document number, so it can only be
generated after proof of filing.

**Rationale:** Premium includes a custom Operating Agreement (2026-09-17
package pricing; Stripe Premium product), and no generator or template
existed. The wording comes from the "Operating Agreement Templates for
Review" doc (rev 6). Sections the doc described by reference ("same as
the single-member version") are written out in full in the multi-member
template, and are listed in that doc for review.

**Hold:** `OPERATING_AGREEMENT_WORDING_APPROVED = false`. Until Damian
approves the wording, every rendered PDF carries a "Draft wording, not
yet approved. Not for customer delivery" banner. Changing that constant
needs a new entry here that cites his approval. No delivery step is
wired. Rendering has only been run on fictional sample data
(`src/scripts/renderOperatingAgreementSamples.ts`).

**Not yet collected by the interview:** initial contribution and
successor (optional, so they render as blank lines to write in); and,
for multi-member filings, each member's percentage, the borrowing limit,
the buy-out payment period and the tax representative. Multi-member
agreements cannot be generated until the interview collects those four.

**Supersedes:** —

---

## 2026-10-01 — Formation package assembled as one PDF; wording held as draft

**What exists now:** `server/src/pdf/formationPackage.ts` builds the cover
letter and next-steps contexts and puts the parts in package order:
cover letter, Articles, the state's filing confirmation, Operating
Agreement (Premium only), next steps. `render_pdf.py` gains `/merge-pdf`
(pypdf, already in requirements.txt; same shared-secret auth, at most 10
parts and 25 MB) and three templates: `formation_cover_letter`,
`formation_next_steps`, and `formation_placeholder_page` (samples only).
The style partial is renamed `partials/document_styles.html.j2`.

**Rationale:** Damian's rule is that every LLC filer gets the branded
delivery package, and delivering it is the proof-of-filing step that
collects the card hold. Wording comes from the "Operating Agreement
Templates for Review" doc (rev 10).

**Hold:** `FORMATION_PACKAGE_WORDING_APPROVED = false`, so every rendered
page carries the "not for customer delivery" banner. A package can't be
assembled without the state's filing confirmation, and a Premium package
can't be assembled without the Operating Agreement. No delivery step is
wired; only fictional sample data has been rendered
(`src/scripts/renderFormationPackageSamples.ts`).

**Known gap:** the Articles template is A4, the new documents are US
Letter, so a package mixes page sizes until the Articles template is
changed (a filed-document change, so not made here).

**Supersedes:** —

---

## 2026-10-10 — Operating Agreement: approved cited wording in the generator; new layout; no state seal

**Approval:** Damian approved the wording in the "Templates With
Citations" tab (rev 6) in chat on 2026-10-10 at 20:08 ET ("it's
definitely approved"), including the 12 cross-check fixes and the
"Electronic signatures are valid" line. He did not approve the
typesetting, so the layout was redone and is awaiting his review.

**What changed:** both Operating Agreement templates now carry that
wording with each Florida statute citation printed right after the
provision it supports. The tab's "[Use when ...]" instructions are
template conditions and never print. The context adds `managers`
(name and address) for the Schedule A manager row; a manager without an
address is now a named gap. s. 605.04074 was confirmed in the 2026
edition before release (last section that had only been checked in 2023).

**Layout:** new `partials/agreement_styles.html.j2` and
`partials/agreement_macros.html.j2`: Oswald Bold Title Case headings
kept with the following text, Roboto body, hanging section numbers,
citations in small muted italic kept on one line each, running header
from page 2, signature block kept together, Schedule A on its own page.
Fonts are embedded from `assets/fonts/brand/` (Oswald and Roboto, SIL Open
Font License 1.1, license files alongside); `.gitignore` now allows that
folder only. The formation cover letter, next steps and the Articles are
unchanged.

**State seal removed from the agreement:** s. 15.03(3), Fla. Stat.,
reserves affixing the Great Seal to the Department of State and requires
its approval for any reproduction (second-degree misdemeanor otherwise).
The live Articles of Organization template still prints it; removing it
there is a production change awaiting Damian's decision.

**Hold:** `OPERATING_AGREEMENT_WORDING_APPROVED` stays false until Damian
approves the PDF output; until then every PDF carries "Review copy. Not
for customer delivery." A Florida attorney read is still recommended
before customer delivery.

**Supersedes:** the wording source and banner text in the 2026-10-01
Operating Agreement entry.

## 2026-11-23 — Bank-Ready ($499) formation packages include the Operating Agreement

**Rationale:** The Offer Master (migration 0029) and /pricing sell Bank-Ready with a custom Operating Agreement and Banking Resolution, but the formation package builder added an Operating Agreement only for Premium, so a Bank-Ready cover letter would have omitted a document the customer paid for. Found while rendering the Appendix C specimen package on 22 Nov 2026; Damian decided the fix on 23 Nov 2026. `includesOperatingAgreement` is now true for `fasttrack` and `premium`; File It (`diy`) still carries none. `orderPackageParts` refuses a Bank-Ready package without the agreement.

**Supersedes:** The "Premium only" rule in the formation package header comment and `includesOperatingAgreement` (same file, earlier revision). No earlier DECISIONS entry.

## 2026-11-25 — Operating Agreement generator merged and wired; Banking Resolution drafted behind a switch (A6Y2-T144 Dispatch 10)

**Owner decisions (Damian, 25 Nov 2026, relayed by the dispatcher):** "Review & merge it" (the Operating Agreement generator); Banking Resolution "Draft for my review"; Deal fields "Create both" (`Operating_Agreement_Stat` picklist, `RA_Acceptance_Status` text, created and read back by the dispatcher).

**What changed:** the generator branch (`claude/operating-agreement-generator` and #13, Bank-Ready includes the agreement) is rebased onto main. `formation/operatingAgreementJob.ts` runs every 10 minutes:
- **Register:** every verified Deal (`VERIFIED_DEAL_JOIN`) gets "Pending Generation" for Bank-Ready (FASTTRACK) or Finance-Ready (PREMIUM, including the $139 kickoff order), and "Not Included" otherwise. An Article VI request on a package without the agreement is flagged to ops.
- **Generate:** after proof of filing, generates the agreement and stores it in `formation_documents` (migration 0034).
- **Sync:** writes the current status to `Operating_Agreement_Stat`.

Agreements needing answers the interview does not collect (owners and percentages, borrowing limit and the like) are generated by `POST /api/ops/operating-agreement/:orderId`. Nothing is delivered to customers: `OPERATING_AGREEMENT_WORDING_APPROVED` stays false (review banner), and "Delivered" is never set by code.

**Banking Resolution:** single- and multi-member DRAFT templates (`templates/banking_resolution_*`). Every page prints "DRAFT – pending owner approval". They are generated only when `BANKING_RESOLUTION_ENABLED=true`, which is off by default. The wording for Damian's review is in the T144 artifacts (`artifacts/d10/Banking-Resolution_DRAFT-wording-for-review.md`).

**Filing date:** the agreement's "Filed" date is the Florida date when proof of filing was recorded, unless the operator passes `filing_date`.

## 2026-11-25 — Operating Agreement: real filing date, confirmed members (dispatcher review of #32, before 0034)
- **Filed date.** The agreement's "Filed" date is the Sunbiz filing date: the operator supplies it with proof of filing, or on the ops route. It is never the day the proof was recorded (`proof_of_filing_at`). "Effective" follows the Articles.
- **Members.** Members are never inferred from Article IV, which lists authorized persons, not owners. Generation needs one of: the customer's own answer (member-managed with one member, exactly one person listed), the operator's `inputs.members`, or `confirm_members: true`.
- **Package per Deal.** The package is decided per Deal across all its orders. The start date applies to the Deal, and released or refunded orders no longer pin a row.
- **Smaller fixes.**
  - The review banner repeats on every page of draft documents.
  - The cover letter's payment line is neutral ("Your order total is …"); when a hold is captured follows the 25 Nov hold rule.
  - `markGenerated` uses the verified Deal.
  - Deal-write failures use their own column.

## 2026-11-25 — Final card-hold rule, registered agent in Bank-Ready and Finance-Ready, live checkout (A6Y2-T144 final pre-launch round)
**Owner decisions (Damian, 25 Nov 2026):**
- **Holds.** Capture at Sunbiz submission: the operator calls `POST /api/orders/:orderId/sunbiz-submitted` `{ tracking_ref }` when the Articles are submitted; it records `sunbiz_submitted_at` / `sunbiz_submission_ref` and captures the hold (same Stripe idempotency key as proof-of-filing, so never twice). No customer email is sent then; the filing confirmation still goes out with the document number through `POST /api/orders/:orderId/proof-of-filing`, which also captures if the submission was not recorded. A lapsed or released hold is never charged off-session: the saved-card fallback is removed (409 `fresh_consent_required` + ops alert; adapted from open PR #15), and Checkout no longer asks to save the card (`setup_future_usage` dropped). At Day 5 (120 h after authorization, or 1 h before Stripe's `capture_before` if sooner) an uncaptured hold that is neither submitted nor filed is released by `payments/holdRelease.ts`: PaymentIntent cancelled (`abandoned`), order `released`, Zoho Deal field update `Payment_Status` = `HOLD_EXPIRED_ZOHO_VALUE` (owner asked for "Hold Expired"; default "Hold Released" until that picklist value exists) and `Hold_Expires` = the release time (the webhook adds no second Deal update for this cancel), and the customer is emailed a one-time Stripe Payment Link for the same amount, built from the order's own Stripe Prices and carrying `metadata.order_id` on its PaymentIntent, so the existing `payment_intent.succeeded` handler marks the order paid (and restarts a filing the release stopped). A hold that lapsed by itself first (`cancellation_reason` "automatic") gets the same link and email. Paying the link charges the card at once (it is not a new hold); its PaymentIntent is kept in `collected_payment_intent_id` for refunds. An operator closes an unwanted link with `POST /api/orders/:orderId/close-payment-link`.
- **Safe rollout.** `HOLD_RELEASE_START` (default `2026-11-25`, midnight Florida time): only holds authorized on or after it are released; older holds raise one ops alert listing them. `HOLD_RELEASE_ENABLED=off` stops the job. A held order with proof of filing or a recorded Sunbiz submission is never released; it raises one ops alert. Columns: migration 0038. Merge order: apply migrations 0030 to 0039 (and run `verify:prices`) before this merges, since a merge deploys at once.
- **Registered agent.** Bank-Ready ($499, FASTTRACK v3, migration 0037) and Finance-Ready ($997, PREMIUM v3, 0032) include 3 years of registered agent service at the same prices and the same Stripe Prices. A house-agent checkout is covered by FASTTRACK, PREMIUM (including the $139 kickoff) or the $98 `REGISTERED_AGENT_3YR` line (File It), or by an earlier held or paid order with any of them. The $98 line is never charged on top of a package that includes it (`offers/houseAgentRule.ts`): sent in the same cart (website builds from before this change), it is dropped and the package price alone is charged; after an earlier order that included it, it is refused (422).
- **Live checkout.** The server has no test-only gate on `POST /api/checkout/create`; the `?checkout=test` gate is on the website. Unchanged: full-price PREMIUM stays closed (`closedOffers.ts`); Finance-Ready is sold as the $139 kickoff.
- **ST17 hub.** A fourth post-filing topic, `filing_support` (migration 0039). It is copied to the Zoho multi-select only once Damian adds the picklist value and sets `POST_FILING_SUPPORT_ZOHO_VALUE`.

## 2026-11-27 — Banking Resolution wording approved as version 1; DRAFT marks removed (A6Y2-T144 Dispatch 10)
**Owner decision (Damian, 27 Nov 2026, typed directly to the D9–D12 session after reviewing `artifacts/d10/Banking-Resolution_DRAFT-wording-for-review.md`):** "I'm gonna have to give that a version 2 later, but for now that is approved."

**What changed:** the DRAFT header, banner and watermark are removed from `templates/banking_resolution_*`. The wording is unchanged and is recorded as `BANKING_RESOLUTION_WORDING_VERSION = "banking-resolution-v1-2026-11-27"` (`server/src/pdf/bankingResolutionContext.ts`). Stored copies are saved with `draft = false`, and the download name is `…_Banking_Resolution.pdf`. A test fails if DRAFT text comes back into the templates.

**Not changed:** `BANKING_RESOLUTION_ENABLED` stays off, so nothing is generated until Damian switches it on. The six built-in choices (adopted by all members or all managers; default signers; any one signer acting alone; no notary, seal or secretary's certificate; no bank named; general statute references) are part of v1. Version 2 will be a reviewed change that bumps the version constant.

## 2026-11-30 — IRS EIN fax received at POST /webhooks/telnyx-fax (A6Y2-T195, incoming side)
**Owner brief (Damian, 30 Nov 2026):** receive the IRS EIN fax on our Telnyx line (+19542506689, Fax Application "DK EIN Fax", connection_id 3104407973175231735), verify it came from Telnyx, store the PDF privately, link it to the waiting order when it safely can, alert him. Nothing goes to the IRS or a client; reading the EIN stays a human check.

**Decisions made while building it (lead engineer, after reading the code):**
- **Storage.** This backend has no Supabase Storage client or credentials; its private document storage is Postgres `bytea` with RLS on (`formation_documents`). The fax PDF is stored the same way, in `ein_faxes.pdf_bytes` (migration 0044), with byte size and SHA-256; its "storage path" is `ein_faxes/<fax_id>`. No Storage bucket client and no new Supabase credentials were added. Never Render's disk.
- **A missing `TELNYX_PUBLIC_KEY` does not crash the service.** The brief asked for a startup failure; the service also runs checkout and the Stripe webhook, so a crash before the key is set in Render would take payments down. Instead startup logs `[telnyx fax] STARTUP ERROR …` naming the variable and the webhook answers 503 to every request. The same applies to a missing `TELNYX_FAX_CONNECTION_ID` or `TELNYX_FAX_FROM_NUMBER` (without them "ours" cannot be told from "foreign"). Unsigned requests are never accepted.
- **Signature by hand** with `node:crypto` (no telnyx SDK in the repo, no new dependency). The key is accepted as base64 of the raw 32-byte key (what the portal shows), base64 DER, or PEM.
- **De-duplication** by the Telnyx event id in `telnyx_fax_events`, which keeps only the event type, fax id and times: never the payload, which holds the temporary `media_url` and the sender's number.
- **After the 200.** The download runs after the response, in-process. Because the process can stop between the two, a sweeper in `index.ts` (`TELNYX_FAX_SWEEP_INTERVAL_MS`, default 60 s, `0` disables) retries faxes still waiting for their PDF, always refreshing the link first (the link is never stored). At most 5 attempts, then `download_failed` and one alert.
- **Two SS-4 statuses** (0044 drops and re-creates `orders_ss4_status_check`, by the name 0043 gives it explicitly; neither is applied yet): `awaiting_ein` (faxed to the IRS, no EIN yet) and `ein_fax_received` (EIN fax linked, a person must check). Both are as final as `signed`: every guard in `ein/ss4Section.ts` that protected `signed` now protects all three (`SS4_FINAL_STATUSES`). Nothing in this change moves an order into `awaiting_ein`; the outbound fax step will.
- **No automatic linking (Damian, 30 Nov 2026).** Every complete fax is stored `unmatched` with `match_result` `awaiting_approval`, whatever the number of orders awaiting an EIN (that number is recorded in `match_candidates` and shown in the alert, for information only). Nothing links a fax to an order without Damian's approval, given today with the operator route `POST /api/ein-faxes/:faxId/link`. A partial or failed fax is stored `partial`, also unlinked. This PR receives, verifies and stores; proposing a match is a separate PR, and even that only proposes (an Approve/Reject card in Zoho Cliq). This replaces the first version's rule that linked a fax automatically when exactly one order was awaiting an EIN.
- **Alerts** go through the existing `sendOpsAlert` and never carry fax content, an EIN, the from-number or the link. Logs carry only event type, fax id, status, page count, match result and an error code.
- **Review fixes (same day).** (1) A wrong link is undone with the operator route `POST /api/ein-faxes/:faxId/unlink`: fax back to `unmatched`, order back to `awaiting_ein` with a history entry, both rows locked in one transaction; then the right fax is linked. The from-number is still not put in the alert (D9). (2) The alert and the Telnyx delete no longer run only in memory after the store: `ein_faxes.next_followup_at` records that a follow-up is owed, the sweeper finishes it if the process stopped, `alerted_at` is set only when `sendOpsAlert` reports delivery, and each step is bounded (5 alert attempts, 5 delete attempts then one alert) and runs in its own try so a failed alert never skips the delete. (3) A `fax.failed` that arrives while the PDF is downloading no longer drops the PDF: it is stored as partial, check manually. (4) A webhook event that cannot be recorded (e.g. 0044 not applied) alerts at most once per 15 minutes, and a fax that never finishes arriving is alerted after 15 minutes. (5) The raw-body mount is one helper (`mountTelnyxFaxWebhook`) used by both `index.ts` and the tests, with a test pinning its place between CORS and `express.json()`.

**Unconfirmed at Telnyx (coded defensively):** the inbound fax events are documented only by example (not in the OpenAPI spec or the webhook catalog), so every field is optional; that inbound fax webhooks are signed like other Telnyx webhooks; whether the refreshed link is readable at once from `GET /v2/faxes/{id}` (the refresh call does not return it); whether `DELETE /v2/faxes/{id}` also purges the stored media; which status an expired link returns (403, 401, 404 and 410 are all treated as expired); Telnyx's retry count and timeout for fax webhooks.
