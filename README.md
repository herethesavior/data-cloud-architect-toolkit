# Data Cloud Architect Toolkit (DCAT)

DCAT is a local-first, read-only workbench for exploring Salesforce Data 360 metadata. It reads metadata through Salesforce CLI on your own machine and never asks you for a password, token, auth URL, or client secret.

There are two ways to use it:

| Mode | Use it when | Salesforce login happens |
| --- | --- | --- |
| **Local** | You want the full app on your own computer. | In Salesforce CLI on that computer. |
| **Hosted** | You want the public site plus a small local bridge. | In Salesforce CLI on the computer running the bridge. |

Both modes include a clearly labelled **Demo** mode. Demo mode needs no Salesforce CLI, no org, and no network access to Salesforce.

- Repository: https://github.com/herethesavior/data-cloud-architect-toolkit
- Hosted site: https://sfdcat.pages.dev/
- **New here? Start with the [Getting Started guide](docs/GETTING_STARTED.md)** — a step-by-step walkthrough from a blank laptop to demo or live data, for both modes.
- Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains the local connector, hosted relay, inventory lifecycle, and view layers in plain language.

> Release status: local discovery, hosted live-org inventory, the outbound bridge, and CI are in place. The current release adds the **Change Impact Analyzer** and the latest stability pass described under [What changed](README.md#what-changed).

## Quick start

> First time on this machine? The [Getting Started guide](docs/GETTING_STARTED.md) walks through installing Node.js and both modes step by step, with checks after each step. The short version is below.

### Try the local app in demo mode

Requirements: Node.js 22.12 or newer (npm included) — see the [Getting Started guide](docs/GETTING_STARTED.md) for per-OS install steps. Then run one command; no source code to download:

```bash
npx -y @dcat-toolkit/dcat@latest
```

Open **http://127.0.0.1:3847**. The app opens in demo mode, so the sample inventory is visible immediately. Leave the terminal open while using DCAT; stop with `Ctrl+C`. Rerunning the command always fetches the latest release.

Developing from a source checkout instead? `npm install`, then `npm start` serves the same local app on http://127.0.0.1:3847 — it rebuilds the local UI first when the build is missing, stale, or was made for the hosted mode. Local builds go to `apps/web/dist-local`; hosted builds keep using `apps/web/dist` for deployment. `npm run dev` serves an unbuilt development version on http://127.0.0.1:5173. `npm run doctor` checks Node, npm, Salesforce CLI, port, and build state.

### Connect a real org locally

Inside the app: click **Use live** in the header, open **Org Connections**, and follow its steps — Step 1 checks for Salesforce CLI (with a copyable install command if it's missing), Step 2 starts Salesforce CLI's browser login from the page (alias plus optional sandbox URL; credentials are entered in that browser window, never in DCAT), and Step 3 lists your orgs to select. Orgs you already signed in to with Salesforce CLI appear automatically. The header always states the active context:

- `DEMO DATA`
- `LIVE · SANDBOX`
- `LIVE · PRODUCTION`
- `LIVE · NOT CONNECTED`

The mode choice is saved as `dcat.mode` in local browser storage. The local connector itself starts in live mode unless `DCAT_DEMO=true` is set.

### Use the hosted site with a live org

1. Open **https://sfdcat.pages.dev/**.
2. Open **Org Connections** and start **Step 1: Set up SF CLI**.
3. Create a pairing code and run the command shown on screen:

   ```bash
   npx -y @dcat-toolkit/bridge@latest setup --relay <site-url> --code <code>
   ```

   That one command installs Salesforce CLI if needed, installs the bridge, pairs it with this browser session, and starts it. After a restart, run `npx -y @dcat-toolkit/bridge@latest start`.

4. In **Step 2: Connect org**, choose an alias and, optionally, an HTTPS sandbox URL. Salesforce CLI opens your browser for login. DCAT does not collect credentials.
5. **Step 3: View inventory** starts immediately after the org is connected. A disabled Data 360 feature is shown as **Not enabled**, not as a failed retrieval or an empty dataset.

The pairing code is one-time and short-lived. The Worker checks npm for the latest bridge release, caches that answer for one hour, and shares one registry request across concurrent status checks. When a paired bridge is behind, **Step 1** shows a copyable `npm install -g @dcat-toolkit/bridge@latest` command to run on the bridge machine. The hosted wizard always installs whatever version npm currently marks `@latest`; a release is published only after a maintainer approves the staged package with 2FA.

## What DCAT does and does not do

| DCAT does | DCAT does not |
| --- | --- |
| Read metadata with allowlisted, read-only Salesforce CLI commands. | Create, update, delete, deploy, activate, ingest, or refresh org data. |
| Show Data Spaces, DLOs, DMOs, mappings, streams, transforms, and relationships. | Query or display customer or transaction records. |
| Show source endpoint, API version, retrieval time, and confidence for metadata. | Invent counts, objects, or relationships. |
| Mark unsupported, forbidden, and partial results explicitly. | Turn a permissions problem into an empty dataset. |
| Keep exports local and user-initiated. | Send org metadata to a third party on its own. The optional AI assistant (local app only, and it sends nothing until **you** connect a provider) sends your questions and short metadata lookups to that provider, never to DCAT. |

## Use cases

- **Architecture discovery during delivery:** join a project faster by inventorying Data Spaces, streams, DLOs, mappings, transforms, and DMOs, then tracing dependencies and gaps.
- **Business-to-technical alignment:** start from a business attribute and follow it back through the model, mappings, streams, and source systems with labelled evidence.
- **After Hypercare:** when the support period ends and the customer owns the org, use DCAT to confirm the handed-over metadata, bring new admins and architects up to speed, review dependencies before changes, refresh the snapshot as the org evolves, and export diagrams for internal runbooks. Discovery stays read-only: DCAT complements runbooks, monitoring, and change approvals, and it never displays customer or transaction records.

The same three use cases are told as a story on **About DCAT**, including a presentable full-screen deck.

## Safety boundaries

- Salesforce CLI owns authentication. DCAT never asks for or stores usernames, passwords, tokens, SFDX auth URLs, or client secrets. The browser's inventory cache holds metadata snapshots only.
- The browser never runs `sf`. Hosted mode uses an outbound bridge that long-polls the Worker; it needs no open inbound port or tunnel.
- The relay accepts only nine typed operations: `cli.status`, `org.list`, `org.connect`, `inventory.start`, `inventory.status`, `transform.get`, `mode.set`, `compatibility.set`, and `bridge.update`. There is no arbitrary command or URL proxy, no shell, and no SOQL. The API version setting is stored by the bridge at `~/.dcat/api-compatibility.json`; the Worker only sees reported status in the Durable Object.
- Process output is redacted before it is returned to the browser. Bridge storage contains only the relay URL, agent token, and version, written with mode `600`; it never reads the CLI credential store.
- The local connector binds only to `127.0.0.1` and validates Host and Origin headers.
- There is no hosted OAuth. `/api/auth/*` paths are intentionally removed and return `404`.
- Demo data is always labelled **Demo**. It never appears under a live label.

See [SECURITY.md](SECURITY.md) for the full security model.

## How hosted mode works

```mermaid
flowchart LR
    B[Browser SPA] -->|same-origin /api| W[Cloudflare Worker]
    W -->|session, mode, health, demo fixtures| B
    B -->|one typed request + CSRF token| W
    W -->|queued operation| A[Local outbound bridge]
    A -->|HTTPS poll /api/relay/poll| W
    A -->|fixed sf commands, shell: false| SF[Local Salesforce CLI]
    A -->|redacted result /api/relay/respond| W
    W -->|result| B
```

The public site is a static React SPA. A Cloudflare Worker at the same origin owns the browser session, CSRF token, mode, health, demo fixtures, and relay entry points. Hot relay state lives in one SQLite-backed Durable Object per paired bridge. The browser talks only to that Worker.

## Hosted deployment

Workers Builds deploys the root `wrangler.jsonc` with `npx wrangler deploy`. Pages advanced mode deploys `apps/web/dist/_worker.js` from `npm run build:pages`. Both serve the hosted live bridge through the SQLite-backed Durable Object bound as `RELAY_DO`; Pages can bind a namespace exported by a separately deployed Worker. That Worker is a **separate deployment from Pages and must be redeployed whenever `apps/hosted-worker/` changes** (`npm run worker:deploy`, or the `Deploy relay Worker` workflow on pushes to `main`): the two drifted in production once, and pairing failed until the DO Worker caught up. `/api/health` reports the DO protocol state as `relay`, and `npm run check:hosted` proves a full pairing cycle against any deployment.

| Setting | Value |
| --- | --- |
| Build command | `npm install && npm run build:pages` |
| Build output | `apps/web/dist` |
| Worker deploy command | `npx wrangler deploy` (Workers Builds only; also publishes the Durable Object for Pages) |
| Node version | 22.12.0 or newer |
| KV binding | `DCAT_SESSIONS` exactly |
| Durable Object binding | `RELAY_DO` → `RelaySessionDO` (SQLite storage, required on Pages) |

| KV namespace | ID |
| --- | --- |
| Production | `fd2bbc29b1b2427f87ccf9f8e34e6705` |
| Preview | `0155c4acd0054d5bb60519428b14c5ee` |

After deployment, check that `/api/health` returns JSON without touching KV (including `"relay":{"state":"ok"}`) and `/api/auth/*` returns `404`, and run `npm run check:hosted` for a full pairing cycle.

For a local hosted rehearsal, run `npm run pages:dev` and open **http://127.0.0.1:8788**. This now starts the asset-aware Worker with a local Durable Object. For the full dashboard walkthrough, see [docs/CLOUDFLARE_PAGES_SETUP.md](docs/CLOUDFLARE_PAGES_SETUP.md). For the short user guide, see [docs/HOSTED_ONBOARDING.md](docs/HOSTED_ONBOARDING.md).

There are no Worker secrets to set. `apps/hosted-worker/.dev.vars.example` only documents the optional `SESSION_TTL_SECONDS`; never commit a local `.dev.vars`. The standalone Worker commands are still available: `npm run worker:dev`, `npm run worker:dry-run`, and `npm run worker:deploy`.

KV is only an identity/config plane: `session:<id>` and one-time `pairing:<code>` keys. Bridge heartbeats, task claims, and the latest result live in the Durable Object. This matters because the Free KV plan allows **100,000 reads, 1,000 writes, 1,000 deletes, and 1,000 list requests per day** with **1 GB** of storage; the old two-second poll would exceed the read cap with a single always-on bridge. Results are capped at 5 MiB before storage, and unpairing invalidates the agent token in both the session and the Durable Object.

## Using the workbench

- **Navigation:** desktop users can collapse the sidebar to an icon rail; smaller screens use a burger menu. Both controls expose their state to screen readers.
- **Search:** press `Ctrl/Cmd+K` to search the current context's Data Spaces, DLOs, DMOs, streams, mappings, transforms, calculated insights, segments, activations, targets, identity rulesets, data graphs, data actions, and action targets. Results open the matching explorer (the Audiences & Profiles page for the deferred families) or a read-only detail dialog.
- **Data Space filter:** every inventory explorer — DLO, DMO, Mapping, Data Stream, Data Transform, Audiences & Profiles, Data Dictionary, ERD, and Data Lineage — shares one Data Space choice per org, remembered in this browser, so investigating a single space means picking it once. Lists show only objects attributed to that space (mappings derive it from their target DMO with the source DLO as fallback; Data Action Targets, which carry no space in the API, derive it from the data actions that use them), while the ERD and Lineage graphs keep space-less steps visible so flows stay whole. **All data spaces** clears the choice, and following a link to a specific item clears it too so the item is never hidden. The Dashboard stays org-wide. The Change Impact Analyzer keeps its URL-addressable filters but seeds (and writes back) its Data Space filter from this same shared choice.
- **Appearance:** follow the device preference or choose **Light**, **Dark**, or **System** in Settings. Dark mode offers the greenish **Forest** palette (default) and the original navy **Midnight** palette. Font size (**Small**, **Medium**, **Large**) and interface density (**Comfortable**, **Compact**) apply across the workbench. Choices are saved as `dcat.theme`, `dcat.themePalette`, `dcat.fontSize`, and `dcat.density`.
- **Detail drawers:** open from object rows. They have breadcrumbs, tabs, copy actions, no dimming scrim, a width cap of 640px, and scrolling inside the viewport.
- **Freshness:** a compact chip beside each explorer's filters shows **Updated …** with an exact-time tooltip. Loaded org lists and inventories are restored from this browser after a reload, so navigation does not retrieve them again. A stale dot appears for live snapshots older than 15 minutes; use the token-protected refresh action to retrieve a new snapshot.
- **No org selected:** inventory views show **Select an org** as the primary action and **Use demo mode** as the live-mode fallback.
- **Exports:** available from each explorer's **Export** menu. Live exports first show a short notice that the file contains org metadata. All exports stay local. The ERD Explorer adds a portable Mermaid `.mmd` export; the lineage explorer adds SVG, Mermaid, JSON, and Markdown exports — always of the full graph, even when the canvas auto-hides step types on very large snapshots.
- **ERD Explorer:** pan, zoom, drag objects, fit or reset the view, toggle the grid and minimap (nodes colored by DLO/DMO and visible across the whole map — steps outside the current viewport show through a translucent veil instead of disappearing; click a minimap node to jump to it), and use full screen, where **Hide controls** collapses the whole toolbar so the diagram takes nearly the full window (**Show controls** brings it back; leaving full screen always restores it). Auto-layout can arrange objects left-to-right or top-to-bottom and sort them by connections or alphabetically. Object search and detail panels support focusing one object or relationship. Certainty distinguishes source-confirmed links from inferred or unknown links. The Objects selector switches between DMO only (default), DLO only, and DLO + DMO, adding dotted mapping/transform flow arrows so medallion chains are visible; flow arrows carry no cardinality. Relationship cardinality is shown as text (`1:1`, `1:N`, `N:1`, `M:N`) with the raw Salesforce value kept alongside, can be filtered separately from certainty, and above 150 objects the canvas asks you to narrow the view by Data Space or API-name pattern instead. Duplicate connectors are collapsed (one relationship per pair and join field, confirmed winning over inferred; one flow connector per pair listing every mapping or transform carrying it), and a transform draws flow pairs only where the pairing is known — its visual-definition paths, or a single-input/single-output hop — so medallion chains (BRZ → SIL → SIP → GLD) read as one labelled arrow per hop instead of a cartesian web; ambiguous transforms are counted under the canvas and remain fully visible in Lineage. Trace modes (Off, Full path, Upstream, Downstream) highlight the selected object's path and dim the rest, as in Lineage. Both explorers share an API-name pattern filter (starts with, ends with, contains, is exactly, or does not contain — case-insensitive, against API names only) that isolates one naming family such as `EDP_` across the implementations sharing a Data Space, with a live match count and one-click clear, plus a Connected only toggle that hides objects with no links in the current view; both apply to the current session only, and discrete narrowing changes reframe the canvas on the subset. Layout and viewport preferences are stored per workspace context in this browser only.
- **Data Lineage Explorer:** trace source systems → streams → DLOs → mappings/transforms → identity resolution → DMOs → data graphs, data actions, calculated insights, segments, activations, and activation targets on one canvas. Filter by step type, link grounding, Data Space (options show drawn counts), API-name pattern — optionally keeping the path steps between matches so a family reads as end-to-end flow — or Connected only; trace upstream/downstream paths; inspect field mappings, provenance, and integrity gaps; jump to the owning explorer; hide the controls in full screen for a near-full-window canvas; and use the minimap (steps colored by type and visible across the whole map — steps outside the current viewport show through a translucent veil instead of disappearing; click one to jump to it) to navigate large flows. Solid links are Named in metadata, dashed links are explicitly Derived by DCAT, and dotted links name objects missing from the snapshot. Above 200 steps the audience/profile/action kinds hide automatically (with a "Show them" line) so the core flow stays readable, and if the remaining visible steps still exceed 200 the canvas is replaced by the same narrow-the-view guard as the ERD (Data Space, step types, or API-name pattern, with a session-only "draw all anyway" opt-in) instead of mounting a graph that can freeze the page; exports always contain the full graph. Layout, filters, and viewport preferences are stored per workspace context in this browser only.
- **Audiences & Profiles:** one tabbed page for the deferred definition families — Segments, Activations, and Targets under **Audiences**; Identity Resolution, Data Graphs, and Calculated Insights under **Profiles & insights**; Data Actions and Action Targets under **Data actions**. Each tab has search, Data Space/status filters, sortable columns, a summary strip, and a detail drawer with plain-language facts, clickable links to connected objects (unresolved names say "not in this snapshot"), and collapsed technical details. DCAT reads definitions only — never segment members, activation data, profiles, graph data, trigger conditions, or action-target endpoint settings. Families an org cannot provide (or that are turned off in Settings) show a neutral explanation, never a red error.
- **Change Impact Analyzer:** select a DLO, DMO, field, or relationship to review grounded upstream and downstream dependencies before a change. Direct and all-path results are separate, inferred links are labelled, and field-level impact is shown only when the current snapshot names that field. Its Data Space filter is seeded from (and writes back to) the shared per-org choice, while remaining URL-addressable like every other filter on the page. No new metadata is fetched.

## Ask questions with your own AI model (optional)

The local app can answer plain-English questions about the org, such as "How is Enrich Order Items built, and which orders does it keep?" or "Where does this field come from?". It is part of the Home page in the local app and starts answering as soon as you connect a model. Nothing is sent anywhere until you do, and it is **local mode only**: the hosted site cannot call a model.

1. Type a question in the **Ask about this org** box on Home. The first time, a short form asks where your model runs (Claude, OpenAI, a model on your computer, or another OpenAI-compatible provider such as Azure OpenAI, LM Studio, or a company gateway) and for an API key if it needs one. DCAT tests the connection before saving anything, then answers your question. The same options, plus budgets, are under **Settings & Diagnostics > AI assistant**.
2. Pick the **model** and the **depth** (Quick, Balanced, Thorough) from the pills under the question box, like in a chat app. Depth sets how many lookups and how long an answer may be, and uses the provider's own effort setting where it has one. DCAT looks things up **in your browser** (find an object, read a transform step by step, trace a field, check impact, read a KPI or audience definition) and sends only those short results, never the snapshot, to your model. Explaining a transform may first load that transform's detail through the same read-only connection the Data Transform Explorer uses.
3. Every answer shows its sources (verified links into DCAT), any references it could not verify (marked **unverified**), plain-language limits (incomplete metadata, failed lookups), and the tokens it used.

Ask is the first thing on Home and works in every state of the inventory. While the inventory is still loading, the box is already there: it says how much has loaded, and a question that names an object by its exact API name (for example `Individual__dlm`) is answered by reading that one record straight from your org, shown as **from your org** in the lookup list and noted in the answer's limits. This uses the same read-only Salesforce CLI connection as the rest of DCAT, asks for metadata only (never records), and goes ahead of the queued loading work so it does not wait for it. A read takes a few seconds because the CLI starts a process for it, so the lookup shows how long it has been going. A name the loading has already brought in is answered from the snapshot with no extra read, and a type that has finished loading is never read again. An org without Data 360, an empty org, a failed load, and no org at all each say so in the box instead of leaving a box that cannot work.

**If you have just inherited an org**, start with the two questions at the top of the box: "Give me an overview of this org" (what is in it by data space, where the data comes from, how much of the model is mapped, transforms, audiences and activations, and what DCAT cannot see) and "What looks broken, stale or unused?" (streams and transforms whose last run failed or never ran, paused or disconnected streams, scheduled work that has gone quiet, and objects nothing loads, fills, reads or activates). The unused list is **inferred from links in the metadata, not proven**: usage itself lives in Data 360, and run logs and error details are in its Monitoring Center. Both answers say what they could not check.

**Refreshing from the Ask box.** Type "refresh DMOs" (or mappings, streams, transforms, segments, "everything") and a card shows what will reload, including what reloads with it, and waits for you to press **Refresh now**. It works before a model is connected. The assistant can also offer a refresh when what it finds looks out of date, but it can only put the same card on screen: it cannot press the button, and it never says anything was refreshed. Reloading is read-only and changes nothing in Salesforce.

**Skills.** A skill is a short set of written instructions for one kind of question, in the open `SKILL.md` format (a name, a description that says when to use it, then the instructions). Four ship with DCAT, all turned off: reviewing an inherited org, documenting a transform, auditing segments and activations, and reviewing mapping coverage. Add your own under **Settings & Diagnostics > AI assistant > Skills** by choosing a `SKILL.md` file or a skill folder, or by pasting its text. You read the whole skill, and what DCAT's checks noticed in it, before it can be turned on, and a skill with a serious finding needs an explicit "I have read this and trust it". Up to six can be on at once. When one is on, the assistant can load it when a question fits, and you can start one yourself with the **Skill** pill under the question box or by typing `/skill-name` before a question. Answers say which skill guided them. A skill is text only: DCAT never runs a script from it, and it cannot give the assistant new tools, access or permissions, because the read-only lookups, the checking of sources and the limits shown with each answer are in code. While a skill is on, its name and one-line description go to your provider with each question so the assistant knows it exists, and its full text goes only when it is used.

**A conversation.** Earlier answers stay on screen under the newest, folded under their questions (the last four, kept in memory only), and the last two go to the model as context. **New conversation** clears them. A question that failed for a reason a second try can fix has a **Try again** button. Each answer can be copied or downloaded as a Markdown note, and suggests next questions worked out from the records it actually looked at.

**Checking the assistant yourself.** `npm run eval:ask` asks 19 questions about the sample inventory, plus 20 that test when each built-in skill should and should not load, against your own provider and key (`DCAT_EVAL_API_KEY`), and checks the answers with code: the right lookup was made, every citation was verified, an object that does not exist is not invented, a refresh is never claimed, and an instruction planted in the data is not obeyed. It shows what it will do and asks before it spends anything, and it is never run by tests or CI.

Token use stays small by design: a fixed, cacheable prompt and tool set, answers built from small lookup results, a cheap model by default (Claude Haiku), and budgets you control (tokens per request, answer length, lookup rounds, and tokens per session). The key is held in memory for the session unless you choose to remember it, in which case it is encrypted on this device. Settings shows exactly what was last sent. For zero data leaving your computer, use a model running locally.

## Screens

| Screen | What it shows |
| --- | --- |
| Dashboard | Inventory metrics, discovery stages, health, warnings, quick links, and exports. |
| Org Connections | SF CLI setup with labelled bridge and SF CLI versions, pairing, org login, environment, selection, and remove/restore. |
| Data Spaces | Spaces with linked object and stream counts. |
| DLO / DMO Explorer | Searchable objects, relationship badges, tabbed detail drawers, and exports. |
| Mapping Explorer | Source-to-target mappings with field-level detail. |
| Data Stream Explorer | Ingestion streams with source connectors, target objects, status, cadence, and provenance. |
| Data Transform Explorer | Transform overview, a **How it works** tab that reads every step (filters, joins, formulas, aggregations) in plain language with a searchable output-field table, lineage, definition, runs, schedules, and raw metadata. |
| Audiences & Profiles | Tabbed definitions for segments, activations, targets, identity resolution, data graphs, calculated insights, data actions, and action targets, with drawers and cross-links. |
| ERD Explorer | Interactive relationship canvas with drag, zoom/pan, full screen, auto-layout, search, details, certainty filtering, and local exports. |
| Data Lineage Explorer | End-to-end grounded flow across sources, streams, DLOs, mappings, transforms, and DMOs with path tracing, gap detection, details, and local exports. |
| Field Trace | Follow one field upstream or downstream across mappings, transforms, KPIs, and audiences, with the rule at each hop, a confidence label, and a stated stop reason where the trail ends. |
| Change Impact Analyzer | Grounded upstream and downstream dependency review for a DLO, DMO, field, or relationship, with direct/all-path scopes and evidence labels. |
| Data Dictionary | Unified field reference across DLOs and DMOs, filterable by object type and the shared Data Space choice. |
| Settings & Diagnostics | Connector and CLI status plus privacy summary. |
| Help | Task-first documentation with quick answers, connection and status guidance, after-Hypercare support steps, a question-to-explorer map, link-grounding rules, a filterable glossary, privacy limits, and contact links. Topics are URL-addressable so reload, back/forward, and shared links keep your place. |
| About DCAT | Product story with three use cases (discovery, alignment, and post-Hypercare handover), boundaries, roadmap context, and a full-screen deck with a stable slide frame. |

The demo inventory is fully labelled and intentionally healthy. It contains nine DLOs, eight DMOs, eight field-level mappings, six streams, five transforms, two calculated insights, three segments, three activations, two activation targets, one identity ruleset, one data graph, two data actions, two data action targets, and ten labelled ERD relationships so the explorers can be evaluated without implying that live data was discovered. The lineage explorer joins those families into 51 steps and 69 links, including source connector nodes, transform inputs/outputs, and explicit derived links; a few demo definitions deliberately name missing objects so gaps stay visible in demo mode.

## How live discovery works

1. DCAT uses a bridge-owned API version setting: DCAT-recommended `v67.0` by default, latest available, or one of a curated set of specific versions. The version list is checked for diagnostics; in pinned modes a failed check does not stop metadata loading. Demo mode stays fixed at `v65.0`.
2. It probes Data Spaces, DLOs, DMOs, streams, and transforms independently. Mappings are queried per DMO developer name, limited to DMOs the source marks enabled, custom, or externally mapped.
3. A `403` is shown as **forbidden** and an endpoint-level `404` or unsupported endpoint as **unsupported**. A mapping-specific `NOT_FOUND` means that DMO has no mappings and is recorded as no result; malformed responses remain **errors**.
4. Successful families still populate the inventory when other families fail. Discovery Health and **Needs attention** explain the gaps and stay inside the viewport.
5. Transient failures get one retry. Forbidden and unsupported families are never retried. The eight optional families (Calculated Insights, Segments, Activations, Activation Targets, Identity Resolution, Data Graphs, Data Actions, Data Action Targets) load after the core families, never hold up the core "done" state, and stay quiet when an org or an older bridge cannot provide them — Settings can also turn them off entirely ("Load audience and profile definitions"). Segments and Data Graphs are read once per data space (an unscoped call returns only the default space); Activations and Identity Resolution run unscoped plus once per extra space, deduped by id; Data Actions ignore paging parameters, so DCAT sends none and follows a server `nextPageUrl` only if one appears. Data Graph metadata is read with a raised 8 MB output cap for that one call because the endpoint has no paging; anything larger degrades that family to `partial` with an explicit message. An older bridge reports each optional family as `unsupported` with an "update the bridge" hint while everything else still loads.
6. Pagination follows Salesforce `nextPageUrl` values. DMO responses have no continuation cursor, so DCAT reads measured 25-row offset pages until a short page. Transform lists use the `Medium` response filter in pages of 5 that step down (5 → 2 → 1, with a one-row `Small` fallback for a single oversized row) when a response would exceed the CLI output cap, so large transform definitions never enter one CLI response unchecked. With a known Data Space, mapping lookups also send the `dataspace` filter. If the page limit is reached, results are marked **partial**.
7. Loaded org lists and inventory snapshots are saved in this browser's IndexedDB cache (metadata only) for up to 7 days and restored after a reload. Navigation reads that snapshot; only the UI refresh action retrieves a new one with a token-protected request.
8. Transform detail is lazy and read-only: opening a transform calls only three allowlisted GET candidates. Oversized raw definitions are omitted rather than producing an unrelayable result, and each section reports its own status instead of appearing empty.
9. The deferred families are read with measured page sizes that stay well below the CLI output cap: segments, activations, and activation targets use `batchSize=50` offset walks (`50 → 25 → 10 → 5/1` on overflow); identity resolution and data actions/targets send no paging parameters (the server ignores or lacks them); data-graph metadata uses one raised-cap call per data space. Normalizers project a strict allowlist — a Calculated Insight keeps its SQL and field formulas and a segment keeps its filter rule as plain language (the definitions that explain a KPI or an audience), with personal-looking literals masked, while members, counts, parameters, trigger conditions, and endpoint configuration are never stored — and the never-call paths (`/ssot/segments/{id}/members`, `/ssot/activations/{id}/data`, `/ssot/data-graphs/data/*`, `/ssot/data-action-targets/{apiName}`, insight values, queries, profiles, and every write) are rejected by the endpoint registry and relay schema.

Workspace contexts (`demo:${alias}` or `live:${alias}:${orgId}`) namespace inventory, transform, and ERD caches. The org list is also scoped by mode before it is persisted. Switching mode or org cancels in-flight requests and clears the old context before the new one renders, so demo metadata cannot appear under a live label and one org's data cannot appear under another.

## Configuration

Copy `.env.example` to `.env` only if you need to change a local setting. It holds no secrets.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DCAT_PORT` | `3847` | Connector port, always bound to `127.0.0.1`. |
| `DCAT_DEMO` | `false` | Start in demo mode. |
| `DCAT_DATA_DIR` | `.dcat-data` | Reserved for local snapshot and export files. |
| `DCAT_API_COMPATIBILITY_PATH` | `~/.dcat/api-compatibility.json` | Optional bridge-local path for the saved Salesforce API version setting. |
| `SESSION_TTL_SECONDS` | `2592000` | Optional Worker session lifetime; set in `.dev.vars` for local Worker development. |

On the bridge machine, `DCAT_BRIDGE_LOG_LEVEL=debug` includes relay polls and progress checks; `quiet` keeps warnings and errors. Each line is one event with an ISO timestamp, level (`DEBUG`, `INFO`, `WARN`, `ERROR`), source (`bridge`, `installer`, `updater`), and short `key=value` context such as the operation, request id, duration, or retry delay. Repeated failures are summarized, so a multi-day run stays readable. In an interactive terminal the timestamp, level, source, and context labels are colorized for scanning (on by default in Windows, macOS, and Linux terminals); when output is piped or redirected to a file it stays plain text. `--color`/`--no-color`, `FORCE_COLOR`, and `NO_COLOR` override the automatic choice. See `packages/bridge/README.md` for the published bridge's full logging, update, and troubleshooting guide.

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Run the connector and Vite UI together. |
| `npm run dev:connector` | Run only the local connector on port 3847. |
| `npm run dev:web` | Run only the Vite UI on port 5173. |
| `npm run build` | Type-check and build the local UI into `apps/web/dist-local`. |
| `npm run build:hosted` | Type-check and build hosted assets only. |
| `npm run build:pages` | Build hosted assets and the Pages Worker bundle. |
| `npm run pages:dev` | Build and serve the hosted Worker locally with KV and Durable Object bindings. |
| `npm run build:bridge` | Bundle `@dcat-toolkit/bridge`. |
| `npm run pack:bridge` | Build and pack the bridge npm tarball. |
| `npm run build:local` | Build the packaged local app (`@dcat-toolkit/dcat`): web UI + bundled connector + web assets. |
| `npm run pack:local` | Build and pack the local app npm tarball. |
| `npm start` | Rebuild the local UI if missing/stale/wrong-mode, then serve it and the API from the connector. |
| `npm run doctor` | Check Node, npm, Salesforce CLI, port, and build state; print the next command to run. |
| `npm run worker:dev` | Build the hosted UI and run the Worker locally. |
| `npm run worker:dry-run` | Build the hosted UI and verify the Wrangler bundle. |
| `npm run worker:deploy` | Build the hosted UI and deploy the production Worker script (the one exporting `RelaySessionDO` for Pages). |
| `npm run check:hosted` | Smoke-check a hosted deployment: health relay state plus a full pair/poll/status/unpair cycle. |
| `npm run typecheck` | Strict TypeScript check across apps and packages. |
| `npm test` | Run Vitest unit and integration tests. |
| `npm run test:watch` | Watch mode for tests. |
| `npm run test:e2e` | Run both Playwright suites. First run: `npx playwright install chromium`. |
| `npm run test:e2e:local` | Run only the local mocked-connector suite. |
| `npm run test:e2e:hosted` | Run only the hosted pairing, connect, and inventory suite. |
| `npm run test:e2e:local-static` | Run the journey regressions against the packaged local app served statically. |

The bridge source is in `packages/bridge` and is published to npm as `@dcat-toolkit/bridge`. The hosted wizard always installs `@latest`. Tag `bridge-vX.Y.Z` after bumping `packages/bridge/package.json` on `main`; `.github/workflows/publish-bridge.yml` verifies the tag, runs the checks, and stages the package with npm trusted publishing. Configure npm's trusted publisher for `herethesavior/data-cloud-architect-toolkit`, workflow `publish-bridge.yml`, environment `npm-bridge`, with **npm stage publish** as the only allowed action. A maintainer then approves the staged version in npm with 2FA. No npm token is stored in GitHub.

The one-command local app lives in `packages/dcat` and is published to npm as `@dcat-toolkit/dcat` the same way: bump `packages/dcat/package.json`, tag `local-vX.Y.Z`, and `.github/workflows/publish-local.yml` verifies, builds the packaged app (`npm run build:local`), and stages it. Its trusted publisher uses workflow `publish-local.yml` with environment `npm-local` and **npm stage publish** as the only allowed action; the first staged publish creates the package placeholder, after which the trusted publisher can be configured. The hosted site deploys on every merge, but the local package only changes when a `local-v*` release is tagged and approved — bump and tag it for every UI-affecting change, or `npx` users will keep running the previous bundle.

## Salesforce CLI notes

These behaviours were verified against `@salesforce/cli/2.159.7`:

- `sf org list --json` returns orgs under `other`, `nonScratchOrgs`, `sandboxes`, `devHubs`, and `scratchOrgs`. It can include an access token; the adapter strips it immediately.
- `sf api request rest` uses a positional endpoint URL with `--method GET --target-org <alias>`.
- On Windows, DCAT resolves the `sf.cmd` shim to its Node entry point so child processes still use `shell: false` and argument arrays. The resolver uses the platform path separator, so the same tests pass on Linux and macOS.
- `sf org list` can be slow while the CLI refreshes status. It is bounded at 90 seconds and cached for 60 seconds.
- Salesforce CLI commands share auth/config state, so discovery reads are serialized in-process (one `sf` child process at a time). Queued calls start their timeout only after dequeue, and aborted queued calls never spawn. Only the browser-login race opts out so its local alias probe can run alongside the interactive login command.
- Update and beta notices are suppressed. Real Salesforce REST errors on stdout are preserved and shown first. `FUNCTIONALITY_NOT_ENABLED` is reported as **Not enabled**, not as a CLI or update failure.

The Data 360 endpoint allowlist lives in `packages/data360-api`.

## Validation and CI

GitHub Actions runs on pull requests and pushes to `main`:

- typecheck
- unit and integration tests
- local and hosted Playwright suites, serialized in CI
- Pages and bridge builds
- Worker dry run

Actions are SHA-pinned, `GITHUB_TOKEN` is read-only, and Dependabot checks Actions and npm weekly.

Release verification commands:

```bash
npm run typecheck
npm test                       # all unit and integration tests
npm run test:e2e:local         # local mocked-connector suite
npm run test:e2e:hosted        # hosted pairing, connect, and inventory suite
npm run test:e2e:local-static  # journey regressions on the packaged local app
npm run build:pages
npm run build:bridge
npm run build:local
npm run worker:dry-run         # confirms the DCAT_SESSIONS binding
```

Live-site checks covered `/api/health`, `/api/relay/status`, built assets, and the intentional `404` responses from `/api/auth/*`. A live CLI probe returned the exact `FUNCTIONALITY_NOT_ENABLED: This feature is not currently enabled for this user type or org: [CdpDataSpace]` message, confirming honest capability reporting. Bridge bundles are verified locally with `npm run build:bridge`; publishing is staged by the tag workflow and completed only after maintainer approval in npm.

## What changed

Release-by-release notes for every version (including the pre-0.2.0 history) are kept in [CHANGELOG.md](CHANGELOG.md); the entries below highlight the most recent changes.

- Sitewide production review 5 (local + hosted), every fix proven by a failing test first: lost relay claim responses redeliver read-only tasks instead of wedging the slot; a delayed second pairing redemption can no longer mint a second agent token; a revoked pairing no longer executes tasks when the cancelled check reports the revocation; held ack polls cannot skip chunk 0; anonymous session bootstraps and no-op mode/unpair calls cost zero KV writes; transient relay failures report retryable instead of resetting a live pairing; bridge setup redeems the pairing code before the slow Salesforce CLI install; stale pages from scoped restarts no longer merge into fresh relationship/stream passes; transform run history gets a hard page cap and byte budget; redaction covers mixed/numeric/nested credential arrays; Change Impact filter params no longer leak onto other pages and Back/Forward moves focus to the new page; the freshness chip ages on a tick; blocked-storage environments no longer crash ERD/Lineage preferences; `constructor` cardinality no longer canonicalizes via Object.prototype; converged/cross/self edges survive Change Impact and lineage traces; Markdown/CSV/SVG exports escape alias injection, formula bypasses, and XML-invalid controls. `@dcat-toolkit/dcat` bumped to 0.2.20 and `@dcat-toolkit/bridge` to 0.4.20 for the next staged releases.
- Change Impact shares the Data Space choice, and both graph toolbars align (local + hosted): the analyzer's Data Space filter seeds from the shared per-org choice and writes changes back (explicit URL values still win, so shared links stay exact), its target picker is a sticky compact column with segmented Direction/Depth controls above a flexing list, and the shareable-link row truncates to one line. The ERD toolbar mirrors Lineage's anatomy (Find | Data Space | API-name pattern, then the feature filters), and both explorers can hide their controls in full screen for a near-full-window canvas. `@dcat-toolkit/dcat` bumped to 0.2.18 and `@dcat-toolkit/bridge` to 0.4.18 for the next staged releases.
- Shared Data Space filter across every inventory explorer (local + hosted): one per-org choice, remembered in this browser, filters DLO/DMO, Mapping (derived from the target DMO, source DLO as fallback), Stream, Transform, all eight Audiences & Profiles tabs (Data Action Targets derived from the data actions that use them, labelled in the drawer), Data Dictionary, the ERD toolbar, and Data Lineage (its older per-page preference is retired rather than migrated, so a cleared choice can never resurrect). Lists are strict — rows with no recorded space hide while a space is chosen — while the graphs keep space-less steps visible. Following a link to a specific item clears the choice so the item is never hidden, the Dashboard stays org-wide, and CSV/Markdown exports keep following the visible rows. `@dcat-toolkit/dcat` bumped to 0.2.17 and `@dcat-toolkit/bridge` to 0.4.17 for the next staged releases.
- ERD Explorer duplicate, layout, and responsiveness fixes (local + hosted): confirmed relationships now win over inferred duplicates of the same pair and join field instead of drawing coincident solid+dashed lines; mapping/transform flows aggregate to one connector per pair listing every carrying flow; transform pairs are drawn only where known (visual-definition paths or single-input/single-output hops, so medallion BRZ → SIL → SIP → GLD chains read as one arrow per hop) with ambiguous transforms counted under the canvas; switching the Objects selector re-runs dagre instead of mixing two layouts (the overlapping-nodes bug); display arrays keep identity across drags/selections and the minimap rests while dragging. New Trace modes (Off / Full path / Upstream / Downstream) highlight the selected object's path like Lineage.
- Transform visual definitions and graph minimaps corrected (local + hosted): Salesforce's own step coordinates place the wide transform cards closer than their rendered width, hiding connectors under the next card, so the viewer now keeps well-spaced source layouts untouched and pushes only right/down where cards would overlap — every arrow keeps a clear channel, including for demo data and snapshots cached by earlier versions. The ERD and Data Lineage minimaps used an opaque viewport mask that painted over every node outside the current viewport; the mask is now a translucent per-theme veil, so all components stay visible across the map (dimmed outside the viewport, full colour inside) while click-to-jump, pan, and zoom keep working. `@dcat-toolkit/dcat` bumped to 0.2.10 and `@dcat-toolkit/bridge` to 0.4.10 for the next staged releases.
- Sitewide production review 3 (local + hosted), every fix proven by a failing test, executable probe, or browser check first: a claimed-but-cancelled relay task no longer wedges the slot forever and skipped tasks answer `CANCELLED`; `mode.set` survives a busy bridge; stored relay chunks get a delivery grace past the queue deadline; pairing stores bounded CLI/compatibility data; unpairing revokes concurrently paired tokens; the bridge self-update handoff can now actually take the single-instance lock from its predecessor (and reclaims it if the replacement dies); a scoped refresh landing mid-page no longer duplicates rows; a pinned API version the org does not offer falls back to the closest offered version; expected-count replays get their own page budget; browser disconnects now abort transform-detail and org-login CLI work locally; relationship derivation is cached between unchanged pages; zero-row inventories deliver warning-only chunks; redaction covers dotted/array credential shapes and schedule metadata; skipped mapping rows are finally counted; the web client no longer shows orphaned mobile pagination on desktop, resurrects erased caches from another tab, strands keyboard focus when guard panels lift, or presents partial field counts as settled; persisted snapshots missing provenance or endpoint identity refetch instead of crash-looping; the command palette ranks exact matches first; Markdown exports escape backslashes, carriage returns, and raw HTML; ERD transform flows are labelled inferred and SVG self-relationships draw as loops; `build:pages` refuses wrong-mode bundles and `check:hosted` round-trips a real operation. `@dcat-toolkit/dcat` bumped to 0.2.7 and `@dcat-toolkit/bridge` to 0.4.7 for the next staged releases.
- Sitewide production review (local + hosted), every fix proven by a failing test or browser check first: pairing codes redeem exactly once under concurrency, unauthenticated posts no longer burn KV session writes, chunked-result retries no longer restart delivery, bridge text is redacted and bounded at ingestion, abandoned relay objects are alarm-wiped, and version comparison handles prereleases; stopping or updating the bridge now stops its discovery and CLI work, queued-aborted discovery starts can no longer kill the live session, redaction and REST-path validation are tighter, and update handoffs wait for the replacement's first poll; discovery chunks stay within their byte cap however many warnings exist, inferred relationships are indexed (exact objects win; ~90× faster on a 4,000-DMO probe), transient "unsupported"-worded 5xx failures stay retryable, and the web client survives malformed persisted caches with an error boundary. `@dcat-toolkit/dcat` bumped to 0.2.6 and `@dcat-toolkit/bridge` to 0.4.6 for the next staged releases.
- The `inventory.get` operation, the web's all-at-once fallback, and the local `GET .../inventory` route are removed (#104 stage 2): every published bridge since 0.1.5 supports session-based loading, so the fallback only ever served bridges ≤0.1.4 (published for a few hours on 2026-11-18). Such a bridge now gets a clear "update your bridge" error instead of a raw rejection. Ships in the same untagged bump as the engine deletion below.
- One discovery engine now: the batch engine behind `inventory.get` is deleted (~1,100 lines plus its test suite) and the operation — like the local `GET .../inventory` route and cold-cache transform-detail lookups — drains the progressive session to completion instead, so every transport shares identical page sizes, ladders, lane-refill scheduling, statuses, and warnings. The second implementation had drifted (different capability messages, `dmos` staying `available` when every relationship lookup failed, a batch-only aggregate warning, and 500-DMO hard caps that silently truncated mappings/relationships). Transform detail also peeks at the running session for its API version and seed row instead of forcing a full load. Speed is unchanged in kind — a re-drain of the fixture org matches the previous batch timings within noise, at the cost of one extra count-probe call — the win is a single engine to keep correct. `@dcat-toolkit/dcat`, the web app, and the local connector bumped to 0.2.5 and `@dcat-toolkit/bridge` to 0.4.5 for the next staged releases (no release tags are created by this change).
- Inventory families load faster through bounded lane refill instead of batch barriers, in both discovery engines and with no change to page sizes, shrink ladders, or warnings: the batch path (`inventory.get`, used by the web fallback for older bridges/connectors, the local `GET .../inventory` route, and cold-cache transform-detail lookups — demo mode never reaches it) no longer loads optional families, per-data-space chains, mappings, and relationships one at a time; the progressive engine fetches expected-count probes concurrently (applied in family order), drains mapping and optional pages with lane refill instead of one wave per tick, and refills relationship lanes as pages land (per-advance page bounds unchanged). Measured against a latency-simulated CLI capped at the production three shared reads: batch 602 ms → 335 ms on the fixture org and 5,859 ms → 4,454 ms on a synthetic 250-DMO org with jittered call times; progressive 5,866 ms → 4,744 ms on the same large org, with identical call counts and snapshot hashes before and after. Five new tests prove the scheduling (deferred-lookup refill and probe concurrency) fails on the old code and passes now; the full suite (1,087 tests) stays green.
- Sitewide production review (local + hosted), every fix proven by a failing test or browser check first: the hosted `mode.set` operation was cancelling itself (the bridge never suspended on live→demo) and claimed-but-cancelled tasks could be overwritten by new work; unauthenticated hosted GETs no longer mint KV-backed sessions, malformed agent tokens are rejected before touching a Durable Object, the npm version check has a 5s timeout with negative caching, near-expiry sessions respect KV's 60s TTL floor, revocation retries transient Durable Object failures, and the side-effecting bridge status check requires the CSRF token. Locally, a browser disconnect now genuinely aborts discovery start (socket close until the reply is sent — Fastify's `request.signal` keys off the already-fired raw stream `close`), closing the connector stops background discovery, concurrent cold-cache org/inventory/CLI-status reads share one in-flight CLI run, cache writes from before a mode switch can no longer resurrect cleared state, and demo mode no longer spawns the CLI through the bridge executor or CLI refresh. Discovery classification now understands bare `NOT_FOUND`/`FORBIDDEN`/`INSUFFICIENT_ACCESS` error codes, batch pagination stops on repeated or over-long continuations instead of discarding fetched pages, count gaps without a continuation report `partial`, caller cancellation is never retried as transient or marked failed, mapping failures emit one correctly-severitied warning, connector/transform enrichment honours cancellation, and CLI notices on stdout no longer poison JSON or error extraction. The web client survives throwing/blocked storage and corrupt persisted caches (malformed snapshots are dropped and refetched instead of crashing in a reload loop), the palette opens the exact duplicate-named stream clicked and reports first-load inventory as loading, Settings' compatibility save reports a failed refresh instead of claiming one, keyboard navigation moves focus to the new page's main region, saved ERD/Lineage positions survive filter changes, pagination no longer resets when a loading table grows, and "Reset saved layouts" now confirms before deleting. `@dcat-toolkit/dcat` bumped to 0.2.4 and `@dcat-toolkit/bridge` to 0.4.4 for the next staged releases.
- Data Transform details now warm in the background while inventory loads: each transform that has arrived is fetched one at a time (detail, run history, and schedule through the same read-only bundle call the drawer uses), and the inventory progress banner plus the Data Transform Explorer header report "Data Transform Details N/M loaded" beside the loading families. Opening a warmed transform shows its visual definition immediately; one still queued or in flight joins the same request. Warming never fails inventory settlement and a finished inventory never waits for it (on the hosted relay, bundle calls interleave with inventory polls on the single relay slot); failed warms are counted in the progress line, are not retried in the background, and retry when the transform is opened. Demo mode never queues calls, and detail bundles stay session-only cache entries — never part of the inventory snapshot or the persisted cache.
- Large-org discovery no longer stalls in the relationship-lookup phase: queued per-DMO relationship lookups now drain continuously within an advance (still bounded by the shared CLI read lanes and stop signals) instead of advancing one page per tick behind every other phase, which could leave completion stuck at e.g. 2/96 for many minutes. Settled families whose loaded count is within the server's small-gap tolerance of the reported total (e.g. 679 of 681 DLOs) now display the loaded count as the denominator instead of presenting a finished family as permanently incomplete; the reported-vs-returned difference remains in the snapshot warnings. `@dcat-toolkit/dcat` bumped to 0.2.2 and `@dcat-toolkit/bridge` to 0.4.3 for the next staged releases.
- Loading states no longer claim settled outcomes: "Inventory loaded with gaps" and "Inventory complete" appear only on terminal discovery states, Dashboard stages/health stop saying "Complete" mid-load, cross-family joins (mapping badges, space counts, target badges) qualify still-loading families instead of presenting absences, and ERD/Lineage empty states distinguish still-loading and no-match searches from genuinely empty orgs. Also fixed: transform detail refetching after an inventory refresh instead of serving the stale bundle, scoped refreshes covering the families drawers actually join (DMOs for DLO relationships, transforms for ERD flows), duplicate stream API names resolving to the stream the link names, ERD exports honouring the cardinality filter, the lineage trace dimming the whole canvas for a filtered-out selection, palette recovery copy for already-selected orgs, stale persisted lineage Data Space filters, palette opening under an open export menu, deep-link pagination replaying after a filter round-trip, layout priority on the version editor's Cancel during save, and consistent Hide (not Remove) naming for orgs. `@dcat-toolkit/dcat` bumped to 0.2.1 and `@dcat-toolkit/bridge` to 0.4.2 for the next staged releases.
- Local and hosted now render one UI: connection diagnostics, Settings, and Org Connections share a single query, refresh path, and neutral copy in both builds (pairing and bridge updates remain the only hosted-only steps), the local adapter reports its real connector version, and demo-mode guards and org-not-found codes match across transports. Local builds moved to `apps/web/dist-local` so they can no longer be overwritten by — or serve — a hosted bundle, `npm start` rebuilds a missing, stale, or wrong-mode local build before serving, the persisted-cache version has a single source, and `@dcat-toolkit/dcat` was bumped to 0.2.0 (tag `local-v0.2.0` to publish the bundle carrying the dashboard, journey, and spacing fixes). CI now also runs the journey regressions against the packaged local app and builds `build:local`.
- A sitewide user-journey review fixed confirmed navigation and exploration defects: deep-link `?focus=` selections are dropped from the URL once handled (no stale drawer replay on reload or Back/Forward), the skip link no longer breaks Back, page-owned params (`topic`, `tab`, `target`/`direction`/`depth`) no longer leak between views, wrong-path focus links redirect to the owning explorer, navigating resets scroll, and data-space search results land on their filtered Data Spaces card. The Data Dictionary CSV/Markdown exports now contain the visible fields (JSON stays the complete inventory) and its columns sort like every other explorer; missing sort values now sort last everywhere, and changing filters returns paginated tables to page 1. Stream and transform refreshes include the families their drawers join. ERD/Lineage full screen now keeps its toolbar, edge selection moves the camera, keyboard node moves persist, search narrows the large-graph guard, and cross-links widen a saved object-type filter instead of reporting a false "not in snapshot". Change Impact selections are history entries with normalized URLs, Help re-clicks no longer duplicate history, About chapter jumps are Back-friendly, the Compatibility editor's Cancel discards drafts, hosted Step 1 shows the SF CLI install command, erase resets the optional-families toggle, the palette follows the combobox keyboard pattern, the mobile nav closes on desktop resize, and the desktop sidebar compresses (with a scroll fade) so every destination is reachable at common window heights.
- Inventory screens now share one anatomy: sortable table columns, an empty state that clears the search or filters that produced it, and one status-tone classifier for streams, transforms, and run history. DLO/DMO Explorer leads with a summary strip, badges only exceptions, and its drawer opens with clickable connection counts plus links into connected families. The Dashboard inventory path now shows Streams and places Mappings before the DMOs they populate.
- The published bridge now has bounded, timestamped logging: one line per event with level, source, and context fields, debug-only progress polls, and five-minute summaries for repeated failures. Relay calls, CLI installs, and self-updates have deadlines so a stalled process cannot freeze a long-running agent. The npm README documents logging, updates, and troubleshooting for `@dcat-toolkit/bridge`. The local connector used by `npm start` previews org, inventory, transform, and CLI operations in its terminal with the same bounded inventory reporter; local diagnostics label the connector (not a paired bridge), because local mode runs the connector and Salesforce CLI directly on loopback.
- **Org Connections → Step 1** labels the installed connector and Salesforce CLI versions separately in both modes; the connector version appears once the local helper is connected (hosted: once paired).
- The new **Change Impact Analyzer** traces grounded upstream and downstream dependencies from a selected DLO, DMO, field, or relationship. It separates direct from all-path impact, labels inferred and missing paths, and shows field-level impact only when the current snapshot names that field.
- Stream details and exports now show resolved source-connector and configured-connection labels from Data 360 lookups while keeping the raw connector code stable for lineage, joins, and exports.
- A stability pass fixed progressive ERD refresh, normalized case-insensitive joins across explorers, and polished the dashboard hero without changing tested copy or CTA labels.
- The **Data Stream Explorer** lists streams with their source connector, target DLO, status, cadence, and provenance. Command-search stream results open it directly, and its detail drawer keeps the shared breadcrumb, tab, copy, and no-scrim behavior.
- Shared drawers and menus now restore focus only after close animations finish, allow Tab to leave an open export menu, and show a visible message when clipboard access is blocked.
- Connected orgs are classified as sandbox or production from CLI metadata (`isSandbox`, `isScratch`, `isDevHub`) plus safe URL inference. A hyphenated Developer Edition host is no longer mislabeled as a sandbox, and older bridges returning `unknown` are normalized in the web client.
- Switching between demo and live cancels in-flight org fetches, clears the shared org cache, and filters `demo-fixture` orgs out of live views.
- **View inventory** has a per-row **Remove** action with confirmation. It hides the org from DCAT only; Salesforce CLI authentication is untouched. **Show removed orgs** restores it, and reconnecting the alias restores it automatically.
- The Worker shares one in-flight npm registry check across concurrent status requests.
- The Windows `.cmd` shim resolver now uses the platform path separator, so the unit suite passes on Linux as well as Windows.
- The npm lockfile is compatible with npm 10.9.9, which Cloudflare Pages uses during deployment.
- CI is least-privilege, SHA-pinned, and serial for E2E.

## Repository layout

```text
apps/
  web/                 React + Vite + Tailwind workbench
  local-connector/     Fastify local API and CLI boundary
  hosted-worker/       Worker for sessions, health, demo fixtures, and relay
packages/
  bridge/              Local installer and outbound agent CLI
  dcat/                One-command local app package (npx @dcat-toolkit/dcat)
  core/                Domain types, provenance, and operation allowlist
  salesforce-cli/      Safe process wrapper, parsers, and redaction
  data360-api/         Version discovery, endpoint registry, and inventory
  exporters/           Local export helpers
  test-fixtures/       Sanitized CLI output and demo inventory
docs/
  GETTING_STARTED.md
  ARCHITECTURE.md
  HOSTED_ONBOARDING.md
  CLOUDFLARE_PAGES_SETUP.md
```
