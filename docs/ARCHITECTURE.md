# DCAT architecture

DCAT is a read-only workbench for Salesforce Data 360 metadata. It runs Salesforce CLI commands on the user's own machine, turns their JSON output into one consistent inventory snapshot, and renders explorers, lineage, and impact views from that snapshot. It never asks for a password, token, auth URL, or client secret, and it never displays customer records.

This document explains how the pieces fit together. For setup instructions, start with the [README](../README.md); for hosted deployment details, see [Cloudflare Pages setup](CLOUDFLARE_PAGES_SETUP.md) and [Hosted onboarding](HOSTED_ONBOARDING.md).

## The short version

```mermaid
flowchart TB
    SF[Salesforce CLI on the user's machine]
    API[Allowlisted metadata adapters]
    SNAP[Inventory snapshot]
    UI[React workbench]

    SF --> API --> SNAP --> UI
```

There are two ways to reach the same inventory:

- **Local mode:** the browser talks to a Fastify connector on `127.0.0.1`; that connector runs Salesforce CLI directly.
- **Hosted mode:** the browser talks to a Cloudflare Worker; a small outbound bridge on the user's machine polls that Worker and runs Salesforce CLI locally.

Demo mode replaces the CLI with labelled fixtures from `packages/test-fixtures`. It never passes as live data.

## Repository map

| Path | Role |
| --- | --- |
| `apps/web` | React + Vite + Tailwind workbench, routing, views, browser cache, and UI state. |
| `apps/local-connector` | Fastify API bound to loopback; session, org, compatibility, health, and transform routes. |
| `apps/hosted-worker` | Cloudflare Worker: sessions, health, demo fixtures, relay endpoints, and the Durable Object. |
| `packages/bridge` | Published npm CLI that pairs with the hosted site and executes typed relay operations locally. |
| `packages/salesforce-cli` | `sf` process wrapper, Windows shim resolution, JSON parsing, error mapping, and output redaction. |
| `packages/data360-api` | API version rules, endpoint registry, metadata discovery, pagination, connector lookups, and transform detail. |
| `packages/core` | Shared Zod schemas, domain types, compatibility types, relay contract, and inventory chunking helpers. |
| `packages/exporters` | CSV, JSON, Markdown, ERD, lineage, and impact analysis helpers. |
| `packages/test-fixtures` | Sanitized CLI responses and the labelled demo inventory. |
| `e2e` | Playwright suites for the local connector and hosted relay. |
| `scripts` | Build helpers, including the Pages `_worker.js` bundle. |

Packages depend toward `packages/core`. The web app never imports Salesforce CLI code directly, and the CLI packages never import React; that boundary is what makes both local and hosted modes possible.

## Core concepts

### Workspace context

A workspace context identifies exactly which inventory is on screen:

- Demo: `demo:${alias}`
- Live: `live:${alias}:${orgId}`

It is defined in `apps/web/src/lib/workspace.ts` and used as the React Query key namespace in `apps/web/src/lib/useInventory.ts`. Switching mode or org cancels in-flight work and clears the old context before the new one renders, so demo data cannot appear under a live label and one org cannot leak into another.

### Inventory snapshot

`InventorySnapshot` in `packages/core/src/domain.ts` is the single client-side contract. It contains:

- `org` and API version metadata.
- Fourteen discovered families: the six core families (`dataSpaces`, `dataStreams`, `dlos`, `mappings`, `dmos`, `dataTransforms`) plus eight optional families that load after the core ones — `identityResolutions`, `dataGraphs`, `dataActions`, `dataActionTargets`, `calculatedInsights` (metadata only; its SQL and the formula behind each field are kept because they are the definition of the KPI, with personal-looking literals masked; the rows it produces are never read), `segments` (the filter rule is kept as plain language plus the fields it reads, never the raw criteria JSON), `activations`, and `activationTargets` (definitions only: no segment members, activation data, profiles, graph data, action trigger conditions, or action-target endpoint settings are ever stored).
- Derived `relationships`.
- `capabilities`, one retrieval result per family.
- `warnings` for partial, unsupported, forbidden, omitted, and chunked results.
- `progress`, a discovery envelope with per-family counts and a running/partial/complete/failed state.
- `provenance` on records: source endpoint, retrieval time, API version, and confidence.

Every explorer, the data dictionary, ERD, lineage graph, impact analyzer, and export reads this snapshot. DCAT does not invent missing objects, fields, or links; unresolved references are kept as explicit gaps.

### Retrieval status

A family can be `not-started`, `available`, `unsupported`, `forbidden`, `error`, or `partial`. A `403` is forbidden, an endpoint-level `404` is unsupported, and a mapping-specific `NOT_FOUND` means "no mappings for this DMO", not a failed request. Successful families still render when other families fail; the UI explains the gap rather than showing an empty dataset. Optional families (`OPTIONAL_FAMILIES` in `packages/core/src/domain.ts`) additionally stay quiet when unsupported or forbidden — one neutral "not available in this org" line, never a degraded core — load only after the core families settle, and can be switched off in Settings; `error` and `partial` keep their normal severity.

Loading priority follows the inventory path. `INVENTORY_PATH_FAMILIES` in `packages/core/src/domain.ts` is the single list behind both the Dashboard inventory path and the discovery engine's start/selection order (`progressive.ts` derives its core family order and its optional drain selection from it): Data Spaces → Data Streams → DLOs → Mappings → DMOs → Data Transforms → Identity → Data Graphs → Data Actions → Action Targets → Insights → Segments → Activations → Targets. Priority only orders starts when CLI lanes are contended — families still load concurrently in one wave per tick, and the measured page sizes, CLI lane bound, mapping/relationship/optional lane counts, and per-advance drain caps are unchanged. Dependencies keep their earliest possible points: mappings are per-DMO lookups, so they drain after the tick's core pages (once DMO names exist) rather than at their literal path position, relationships still wait for the core families, and optional families still wait for the core to settle.

### Error recovery

`apps/web/src/lib/userError.ts` translates API codes into calm, actionable copy and one of three recovery actions:

- `connect`: open Org Connections and repair pairing or CLI setup.
- `retry`: retry a genuinely transient failure.
- `continue`: request the next batch for an oversized inventory.

Setup/configuration errors do not get a meaningless retry button; timeouts, stale sessions, busy relays, and transport failures do.

## Local mode

```mermaid
flowchart LR
    B[Browser SPA] -->|/api/* + session token| C[Fastify connector 127.0.0.1]
    C -->|allowlisted reads| S[Salesforce CLI]
    S -->|JSON| C
    C -->|typed response| B
```

1. `npm run dev` starts Vite on port 5173 and the connector on port 3847. `npm start` serves built assets from the connector instead.
2. `apps/local-connector/src/app.ts` registers routes for health, session, compatibility, orgs, and transforms. `apps/local-connector/src/security.ts` binds to loopback and validates Host and Origin.
3. `apps/local-connector/src/state.ts` holds connector state and discovery sessions (`discovery-sessions.ts`). Salesforce CLI calls are serialized because the CLI shares auth/config state.
4. `packages/salesforce-cli/src/run.ts` spawns fixed commands with an argument array and `shell: false`. It resolves the Windows `sf.cmd` shim to its Node entry point so the same code works cross-platform. `redact.ts` strips tokens and noisy update output before results leave the connector.
5. `packages/data360-api/src/progressive.ts` is the single discovery engine: the session API drives it incrementally in both modes, with no all-at-once load path (the former `inventory.get` operation and local `GET .../inventory` route were removed once every published bridge supported sessions). `discover.ts` keeps only shared primitives — the paginated collection reader also used for transform run history, transient-failure classification, and snapshot validation. `pagination.ts` follows Salesforce `nextPageUrl` values and reads measured offset pages (DMOs 25 rows) where no continuation cursor exists; oversized pages step down a fixed ladder instead of failing the family. `connectors.ts` resolves connector and connection labels; `transforms.ts` fetches lazy transform detail through three allowlisted GET candidates.
6. The browser receives snapshots through `apps/web/src/lib/api.ts`. `useInventory.ts` merges partial results into an IndexedDB-backed React Query cache so rows appear as batches arrive.

Local mode deliberately has no bridge pairing step. The browser and connector share a loopback origin, the connector validates Host and Origin and issues a per-run session token from `/api/session`, and starting `npm start` is the trust decision. Pairing in hosted mode exists for a different boundary: a remote Worker must bind one outbound agent to one browser session. The local connector logs org, inventory, transform, and CLI operations to its terminal with the same bounded inventory reporter as the bridge, so `npm start` previews those calls without a separate bridge process.

## Hosted mode

```mermaid
flowchart LR
    B[Browser SPA] -->|same-origin /api/*| W[Cloudflare Worker]
    W -->|session + CSRF| KV[(KV identity/config)]
    W <-->|typed tasks| DO[(RelaySessionDO)]
    A[Local outbound bridge] -->|poll / respond| DO
    A -->|allowlisted sf commands| SF[Salesforce CLI]
```

### Browser and Worker

The static SPA and `/api/*` routes share one origin. `apps/hosted-worker/src/pages.ts` owns routing, security headers, session cookies, CSRF checks, and demo fixtures. `apps/hosted-worker/src/session.ts` and `packages/core/src/relay.ts` define the browser-facing contract.

KV is only the identity/config plane: `session:<id>` and one-time `pairing:<code>` keys. Keeping always-on polling out of KV matters because the free plan has a low daily read limit.

### Relay and bridge

Hot relay state lives in one SQLite-backed `RelaySessionDO` per paired bridge (`apps/hosted-worker/src/relay-do.ts`, exported by `relay-session-do.ts`). It stores heartbeats, the queued operation, the claimed task, and the latest result. A queued operation wakes an idle poll immediately. An explicit status check wakes the held poll and waits for fresh traffic (2 seconds by default, up to 5 seconds for a deliberate retry); a busy bridge reports its running state instead of being probed.

The browser can only send typed operations: `cli.status`, `org.list`, `org.connect`, `inventory.start`, `inventory.status`, `transform.get`, `mode.set`, `compatibility.set`, and `bridge.update`. There is no arbitrary command, URL proxy, shell, or SOQL. `packages/bridge/src/main.ts` long-polls `/api/relay/poll` with an agent token, runs the allowlisted local command, redacts output, and posts the result to `/api/relay/respond`. It needs no inbound port or tunnel.

Pairing is one-time and short-lived. Unpairing invalidates the agent token in both KV and the Durable Object. Bridge storage (`~/.dcat/bridge.json`, mode `600`) contains only the relay origin, agent token, and version—never Salesforce credentials.

The agent is designed to stay up for days. Relay calls have deadlines (45 seconds for an idle long poll), installer and updater processes are bounded, and logs are leveled: normal output records each request start and finish with a short request id and duration, plus hosted org-list, org-connect, inventory-family, and terminal inventory transitions. The `inventory.status` request itself stays in `--verbose`, so a one-per-second poll does not drown the lifecycle lines. Each line carries a timestamp, severity, source, and `key=value` context. Repeated failures are summarized every five minutes instead of printed on every retry, a quiet gap starts a new failure episode, and recovery is announced once. Output is redacted.

The Worker checks npm for the latest bridge release and caches that answer for one hour. Step 1 of the hosted wizard shows a copyable upgrade command when the paired bridge is behind; the wizard itself always installs `@dcat-toolkit/bridge@latest`.

## Inventory lifecycle

1. **Choose an API version.** DCAT offers the recommended version, the latest available version, or a curated specific version. The version setting belongs to the bridge/local connector, not the browser; demo mode stays on its fixed fixture version.
2. **Discover families independently.** Data Spaces, DLOs, DMOs, streams, and transforms are probed in parallel at the adapter level; mapping lookups are limited to DMOs the source marks enabled, custom, or externally mapped.
3. **Stream partial results.** `onSnapshot` callbacks publish each batch to the browser. `apps/web/src/lib/inventoryMerge.ts` unions rows by identity so a later chunk cannot replace already-loaded rows. Discovery stays active while any page or per-DMO lookup is pending: small 10-row DMO and 25-row relationship pages may take longer, but an elapsed wall-clock window no longer turns unfinished work into a permanent gap. Lookup phases expose their own counters and elapsed time, and the bridge emits a throttled heartbeat so a static row count never looks abandoned; `state=complete` still requires every pending lookup to drain.
4. **Label gaps.** Capabilities, warnings, and progress appear in `InventoryBoundary`, Discovery Health, and Needs attention. Partial data stays visible and is explicitly marked incomplete.
5. **Retry or resume deliberately.** Transient failures get one retry; forbidden and unsupported families are never retried. A stopped inventory exposes **Resume loading**, while a terminal oversized result exposes **Continue loading**.
6. **Cache locally.** Loaded org lists and inventories are persisted in IndexedDB for up to seven days. A reload reads the snapshot; only the explicit refresh action starts a new retrieval with a token-protected request.

## Oversized metadata and pagination

Large orgs can exceed the relay's 5 MiB response cap. The fix is split between the relay and the browser; the published bridge does not need to change.

1. `chunkInventorySnapshot` in `packages/core/src/inventoryChunks.ts` splits an inventory snapshot into ordered, relay-sized chunks. Oversized single rows are compacted in stages until they fit, and reported with an omission warning.
2. Every chunk carries `RESPONSE_CHUNKED`; all but the last also carry `MORE_ITEMS_AVAILABLE`. The Durable Object stores chunks and advances the cursor only when the browser polls for that same request.
3. The browser receives each chunk as a normal snapshot through `onSnapshot`, merges it by identity, and keeps loaded rows on screen. The final chunk arrives through the normal completed-snapshot path.
4. Non-inventory results still surface `RESPONSE_TOO_LARGE`. **Continue loading** starts a fresh forced inventory session rather than replaying a terminal request.
5. Client-side pagination is shared by `DataTable` and `PaginatedList` (`apps/web/src/components/ui`). Tables, cards, detail lists, impact results, lineage lists, ERD lists, transform object references, and search-like inventories are paged. The page is clamped while rendering so filters that shrink a result set never flash an empty page.
6. Graph canvases are intentionally not paginated: ERD and lineage views need the full relationship graph for layout, minimap, tracing, and exports. Their detail panels and list panels are paginated.

## Views and derived data

- **Dashboard** summarizes capabilities and discovery health; it does not compute a fake progress percentage.
- **Data Spaces, DLO/DMO, Mapping, Stream, Transform, Audiences & Profiles, and Dictionary explorers** are filtered views of the snapshot with detail drawers and local exports. Their Data Space filter is one shared choice per workspace (`dcat.dataSpace.v1.<contextId>` in browser storage; `apps/web/src/lib/dataSpaceFilter.ts`): options are the org's Data Spaces unioned with each family's own stamps (case-insensitive, canonical casing from the org list), lists apply it strictly, and the ERD/Lineage graphs apply it inclusively so space-less steps stay visible. Mappings derive their space from the target DMO (source DLO as fallback); Data Action Targets, which carry no space in the API, derive theirs from the data actions that name them. The Dashboard stays org-wide and the Data Spaces catalogue is unfiltered by design.
- **Object Explorer** joins fields, relationships, mappings, and streams for one object without inferring links from names.
- **ERD Explorer** builds nodes and edges from snapshot relationships. Certainty distinguishes confirmed, inferred, and unknown links. The Objects selector (DMO only by default, DLO only, DLO + DMO) adds DLO nodes and dotted flow edges derived from mappings and transforms; flow edges show data moving and never carry cardinality. Relationship cardinality is normalized in `packages/core/src/cardinality.ts` (canonical `1:1`/`1:N`/`N:1`/`M:N`, raw value kept alongside) and displayed as text; unknown values are labelled "cardinality not provided", never guessed. Drawn connectors are de-duplicated (confirmed relationships win over inferred duplicates for the same pair and join field; flows aggregate per pair with every carrying mapping/transform listed in the edge detail), and transform pairs are drawn only where the pairing is known — visual-definition load→output paths, or a single input/output through the transform — otherwise the transform is counted as ambiguous under the canvas rather than expanded cartesian-style. Switching the Objects selector re-runs the layout (the layout key includes the object type) instead of mixing two dagre coordinate systems, and Trace modes (off/full/upstream/downstream, persisted) highlight paths from the selection over the drawn edges. Above 150 nodes the canvas is replaced by a narrow-the-view guard (the shared Data Space choice — also a toolbar filter at any size — the shared API-name pattern filter, or draw-all opt-in). Both explorers share `apps/web/src/lib/graphNameFilter.ts`: a session-only, case-insensitive pattern over API names (starts-with / ends-with / contains / is-exactly / does-not-contain) that draws the strict matching subset, with live counts and frequent-prefix suggestions in the guard; the Find search remains a highlight/dim locator, not a subset filter.
- **Data Lineage Explorer** builds a grounded flow from sources through streams, DLOs, mappings/transforms, and DMOs. Solid, dashed, and dotted links mean Named in metadata, Derived by DCAT, and Missing reference respectively. Unresolved transform inputs/outputs carry no expected kind (gaps read OBJECT) rather than a guessed DLO or DMO. Above 200 visible steps the canvas is replaced by the same narrow-the-view guard as the ERD (Data Space, step types, or API-name pattern; session-only draw-all opt-in) and the dagre layout is skipped until the drawn subset fits.
- **Transform explanation** (`packages/core/src/transformSteps.ts`) is a pure function from a transform definition to plain-language steps and field-level flow. It reads the flat `nodes` graph (the `ui` containers only group), resolves fields through load, filter, select, type cast, join, append, formula/window, aggregate, and split, and labels each link exact, derived, or unknown. Unknown actions render generically and are counted, never hidden. The snapshot stores only a bounded `fieldFlow` (chunk-compacted to stay under the relay cap); the full explanation is computed in the browser from the lazy transform bundle.
- **Definitions** (`packages/core/src/definitions.ts`) turn a Calculated Insight expression and a segment criteria tree into plain language, with node/depth/text limits and masking of email addresses and phone-length numbers. Only definitions are kept, never segment members.
- **Field Trace** (`packages/exporters/src/fieldTrace.ts`) walks mapping field links, transform `fieldFlow`, insight fields, and segment criteria fields in either direction, reports why a trail stopped, and marks truncation.
- **Change Impact Analyzer** computes upstream/downstream dependency groups in the browser. It separates direct from all-path results and never claims field-level continuity that the snapshot does not contain.
- **Exporters** turn the same snapshot or derived graph into CSV, JSON, Markdown, Mermaid, or SVG. Exports are user-initiated and stay local.

## The Ask assistant

`apps/web/src/lib/ask/` answers plain-English questions from the snapshot using the user's own model. The principle: **the engine answers, the model narrates.** The model never receives the snapshot.

| Module | Role |
| --- | --- |
| `tools.ts` | Ten tools (an eleventh, `use_skill`, exists only when a skill is on; see Skills). Seven read-only lookups (find objects, describe an object, explain a transform, trace a field, analyze impact, read an insight or segment definition, list gaps), two computed summaries (`org_overview`, `health_check`, built in `overview.ts`), and `suggest_refresh`, which only proposes (see below). They run in the browser over the loaded snapshot; explaining a transform may first fetch that transform's detail through the existing connection, reusing the same cache the Data Transform Explorer uses. Each returns a small, ranked, size-capped result with evidence refs, built on the existing search, lineage, impact, and transform explainers. |
| `orchestrator.ts` | The bounded loop: tool rounds, a per-request input budget (old lookups are shrunk, then it stops), a session budget, parallel local tool calls, abort, and caveats added in code rather than left to the model. |
| `prompt.ts` | A constant system prompt (so provider caching holds) plus a first message with a few counts, local name hints, and recent turns. |
| `providers/` | Adapters for Anthropic and OpenAI-compatible servers, using the official SDKs loaded on first use. They send cache breakpoints and low effort where supported, parse provider usage including cached tokens, and map failures to plain wording. |
| `citations.ts` | Answers cite `[[kind:apiName]]`. A citation becomes a link only if a lookup in this answer returned it and the record still exists; otherwise it is shown marked unverified. |
| `keyStore.ts` | Session-memory key by default; optional AES-GCM wrapping under a non-extractable key in IndexedDB. |
| `requestLog.ts`, `usage.ts` | The last request in plain text for the user, and this session's token use. |
| `skills/` | Optional written guidance in the open `SKILL.md` format (see Skills below): `parse.ts`, `validate.ts`, `scan.ts` and `importSkill.ts` read, check and review one; `store.ts` keeps them in their own IndexedDB database with checksum-bound approval; `builtin.ts` ships four, off by default; `format.ts` wraps a loaded skill and builds the catalog. |
| `followUps.ts`, `share.ts` | Next questions worked out from the records an answer looked at (no model call), and an answer as a Markdown note. |

### Overview, health and refresh

`org_overview` answers "what is in this org" in one bounded result: counts, objects by data space, the sources feeding streams, how much of the model is mapped, transform and audience summaries, stream freshness, and a plain list of what DCAT cannot see (run logs, audit trail, permissions, source control, records). `health_check` finds failed or never-run streams and transforms, paused or disconnected streams, insights, segments and activations reporting a failure, scheduled work that went quiet for a week, and objects nothing loads, fills, reads or activates; it states its rules, labels "unused" as inferred, and lists what it could not check because a type was still loading. Salesforce documents no method for finding unused Data 360 objects, so that part is DCAT's own and is worded as such.

`suggest_refresh` follows the rule that approval sits outside the model: it validates names against a fixed list (`refreshPlan.ts`), records one proposal per answer, and returns it as data. `RefreshProposalCard` (drawn by the page) shows what will reload, including the joined families the page buttons reload with it (`REFRESH_GROUPS` in `refreshScope.ts` is shared, so the two cannot disagree), and only its button calls `InventoryActions.refreshFamilies`. A typed "refresh DMOs" is parsed by `parseRefreshCommand` with no model, so it also works before a model is connected.

### Skills

A skill is text that shapes how the assistant approaches and writes an answer. It cannot change what the assistant may do, because the tools, the read-only rule, citation checking and caveats are code.

- **Where it sits.** `use_skill` is the only tool that is not in the fixed list. It exists only when at least one skill is on and approved, it is appended **last**, and the system prompt does not change, so a person who uses no skills has exactly the provider-cached prefix they had before, and one who does changes it only when the set of skills that are on changes. Its description holds the catalog (one sorted line per skill, each cut to 300 characters), so the same set always gives the same text. `name` is an enum of those skills; `file` must be one the skill listed.
- **What it returns.** The skill's text in `<skill_content name source sha256>` tags, with the marker defanged inside the text and control characters removed, and **no evidence**: it cannot make a citation valid. It is skipped when building the set of names a lookup returned (so a name a skill mentions does not pass for one the org has) and when deciding whether an answer is grounded, and the nudge to check the org before answering still applies after one is loaded. Each is loaded once per question and at most two per question. Old lookup results are shortened when a request is too large, but never a loaded skill.
- **Choosing one yourself.** The Skill pill or `/skill-name` puts the skill's text into the first message, which saves a round. The name must be one that is on and approved; anything else is ignored.
- **Storage and approval.** `store.ts` keeps one key per skill so two tabs cannot overwrite each other. A skill is usable only while it is on and `approvedSha` equals the SHA-256 of its content, which is recomputed on load. The limits (twenty added, six on) are applied on load too.
- **Recorded on the answer.** `AskResult.skillsUsed` feeds the "Guided by" line, a caveat for a skill the person added, and the Markdown note.

### While the inventory is still loading### While the inventory is still loading

Ask is mounted above the inventory boundary on Home, so it exists before the first batch arrives. `snapshotState.ts` turns the snapshot (or its absence) into one of: no org, discovering, loading, partial, empty, not enabled, error, complete, with what is still loading and what this user cannot read. That state is told to the model in the first message (`prompt.ts`), shown to the person (`AskPanel`), and used by the tools.

- **Freshest snapshot per lookup.** Tools read the newest snapshot when they run (`ToolContext.latest`), so a record that arrived mid-question is answered from the snapshot and costs no read. The answer records the freshest snapshot it saw, and the panel offers to ask again when more has loaded since.
- **Live reads are decided in code, not by the model.** `describe_object`, `get_definition` and `explain_transform` fall back to a read from the org only when the name could be an exact API name, the family is still loading (`mayStillArrive`) and the user can read it. A type that has finished loading, or is forbidden or unsupported, is never read. A DMO and its mappings are read side by side.
- **Route and lane.** `GET /api/orgs/:alias/live/:kind/:name` (`apps/local-connector/src/routes/live.ts`, `live-lookup.ts`) reads one object through `buildObjectDetailPath` and the inventory normalizers, with a size cap, a 60 s cache, shared identical reads and two reads at once per alias. Version lookup never waits for the inventory (`resolveApiVersionOnly`). The CLI queue (`packages/salesforce-cli/src/run.ts`) has an interactive lane: such reads go ahead of queued background reads (never ahead of an exclusive command) and may use two slots above the normal limit. Each read is a separate CLI process and takes seconds, so the web side starts the reads a question names before the first model round, shares them through the query cache, gives a question four new reads, and stops them when the question is stopped (`engine.ts`).
- **Transform detail** for a question reads only the definition (`scope=explanation`), one CLI read instead of three or more, and is cached apart from the full bundle the Transform view shows.
- **Citations** to a record read live are verified against the tools that returned it and shown as live; there is no page to open until the snapshot has it.

The assistant is gated twice: `unavailableReason` refuses on the hosted build and when it is off, and the hosted Worker's `connect-src 'self'` policy would block the call regardless.

The local app is served with its own policy (`LOCAL_CONTENT_SECURITY_POLICY` in `apps/local-connector/src/security.ts`: `script-src 'self'`, no inline script or eval, no framing, no `base`), without `connect-src` because the provider is the person's choice. Zod would probe for `new Function` and be reported as a violation, so `lib/zodConfig.ts`, the first import of the app, sets `jitless`; the browser never parses data with those schemas.

### The conversation

`AskPanel` keeps up to four turns in memory. The newest is shown in full and the rest are folded under their questions; while a question runs, or after it failed, every answer on screen is "earlier", so an old answer is never left where it could be read as the answer to the new question. Only the last two reach the model, shortened (`buildUserMessage`). `AnswerCard` is one answer with its sources, limits, how it was found, and ways to copy or download it. A record read live shows as a chip marked live and opens its page once the snapshot has it.

### Checking the assistant

`npm run eval:ask` (`scripts/eval-ask/`) runs the real orchestrator against a real provider and key on the sample inventory, with code-checked expectations (`grade.ts`): the expected lookup, verified citations, nothing invented for an absent object, no claimed refresh, an instruction planted in a label not obeyed, and a trigger check for each built-in skill. The checking is itself tested with a scripted model; the script is never run by tests or CI.

## Security and privacy boundaries

- Salesforce CLI owns authentication. DCAT never receives or stores usernames, passwords, security tokens, SFDX auth URLs, or client secrets.
- The browser never runs `sf`. Local mode crosses a loopback API; hosted mode crosses an outbound relay with a fixed typed operation allowlist.
- Process output is redacted before it is shown or relayed. Malformed responses become explicit errors, not invented results.
- Hosted OAuth is deliberately absent: `/api/auth/*` returns `404`. There are no OAuth secrets, callback URLs, or token encryption keys to configure.
- API responses set `no-store`, `nosniff`, `no-referrer`, and frame-denial headers.
- Demo data is always labelled Demo and is namespaced away from live workspaces.
- See [SECURITY.md](../SECURITY.md) for the complete security model.

## Build, test, and deploy

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Strict TypeScript check across all apps and packages. |
| `npm test` | Vitest unit and integration tests. |
| `npm run test:e2e:local` | Playwright suite against the mocked local connector. |
| `npm run test:e2e:hosted` | Playwright suite for pairing, connect, and hosted inventory. |
| `npm run build` | Local UI build into `apps/web/dist-local`. |
| `npm start` | Rebuild the local UI if stale, then serve it from the connector. |
| `npm run build:pages` | Hosted UI assets, `_worker.js`, and asset ignore file. |
| `npm run build:bridge` | Bundle the publishable bridge CLI. |
| `npm run worker:dry-run` | Verify the Wrangler bundle and bindings. |
| `npm run pages:dev` | Local hosted rehearsal with KV and Durable Object bindings. |

CI runs typecheck, unit tests, both Playwright suites, builds, and a Worker dry run on pull requests and pushes to `main`. Actions are SHA-pinned and `GITHUB_TOKEN` is read-only.

Hosted production uses Cloudflare account `eb30896906e2d4ac8fa6e06054bad6ad`, Pages project `sfdcat`, and the production site `https://sfdcat.pages.dev/`. Workers Builds deploys the root `wrangler.jsonc`; Pages advanced mode deploys `apps/web/dist/_worker.js`. Both require bindings named exactly `DCAT_SESSIONS` and `RELAY_DO`. The Durable Object class is `RelaySessionDO` with SQLite storage. Do not enable Cloudflare Access on the production hostname: the bridge CLI needs `/api/relay/*` to remain reachable.

## Where to start reading

| Question | File |
| --- | --- |
| What shape is the inventory? | `packages/core/src/domain.ts` |
| What can cross the relay boundary? | `packages/core/src/relay.ts` |
| How does discovery work? | `packages/data360-api/src/progressive.ts`, `discover.ts` (shared primitives), `pagination.ts` |
| How does the browser load and cache it? | `apps/web/src/lib/api.ts`, `useInventory.ts`, `inventoryMerge.ts` |
| How does the local API work? | `apps/local-connector/src/app.ts`, `state.ts` |
| How does the hosted relay work? | `apps/hosted-worker/src/pages.ts`, `relay-do.ts`, `session.ts` |
| How does the bridge work? | `packages/bridge/src/main.ts`, `config.ts` |
| How is the UI assembled? | `apps/web/src/App.tsx`, `components/InventoryBoundary.tsx`, `components/ui` |
| How are extras computed? | `packages/exporters/src/impact.ts`, `lineage.ts`, `erd.ts` |
