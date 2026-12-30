# Changelog

All notable changes to DCAT are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
two release tracks: the local app (`@dcat-toolkit/dcat`, tagged `local-v*`) and
the hosted bridge (`@dcat-toolkit/bridge`, tagged `bridge-v*`). Sections below
are headed by the release that shipped the change; where both tracks shipped
together, both versions are named.

This file was reconstructed on 2026-12-11 from the full git history (release
tags and squash-merged commit titles) and the "What changed" notes that
previously lived only in `README.md`. Entries before the first tags are grouped
by release train rather than by individual unpublished versions.

## [Unreleased]

## [Local 0.4.0 and Bridge 0.5.1] — 2026-12-31

Ask works while the inventory is still loading, empty or partial, can use skills, keeps a conversation, and the interface is easier to read for people who are not architects.

The bridge is rebuilt with the updated shared packages: data streams now carry the outcome of their last run, and the Salesforce CLI queue has an interactive lane that the bridge itself does not use. Nothing in the hosted site or the bridge's typed operations changes.

### Added

- **Ask on Home from the first moment.** It is the first card on Home and is no longer hidden behind the inventory loader. Before anything has loaded it is usable and says so; while loading it says how much is in; with gaps it says what did not load and what this user cannot read; an org without Data 360, an empty org, a failed load, and no org each say so instead of showing a box that cannot work. The placeholder and example questions come from the org's own records.
- **Live lookups.** A question that names an object by its exact API name is answered by reading that one record from the org while the inventory is still loading (data model and lake objects with their mappings, streams, insights, segments, and transforms). GET-only Data 360 metadata through the existing Salesforce CLI connection, the same projection and masking as the inventory, never records. The lookup is shown as it runs, with how long it has taken, and tagged **from your org** afterwards. Whether to read live is decided in code, only for a type that is still loading and that the user can read.
- **Honest answers about loading.** The model is told how much has loaded and not to claim a record does not exist while its type is still loading. Answers say when the inventory was still loading, how many records were read from the org, and what this org will not let the user read, and offer to ask again once more has loaded.
- **Interactive lane for Salesforce CLI reads** so a question is not queued behind loading, and transform detail for a question reads only the definition.
- Home: a dismissible "You are looking at sample data" note with next steps, the guided questions right under Ask, and Field Trace and Change Impact in "Go deeper".
- Graph toolbars (Lineage, ERD): the controls people reach for stay in view (search, filters, trace, zoom, fit, full screen) and step types, layout, grid and minimap are one click away under **More options**.

- **For someone who just inherited an org.** Two new starters lead the Ask box: "Give me an overview of this org" and "What looks broken, stale or unused?". They are backed by two new lookups, `org_overview` (counts, objects by data space, sources, how much of the model is mapped, transforms, audiences, freshness, and what DCAT cannot see) and `health_check` (failed or never-run and paused streams and transforms, failures on insights, segments and activations, scheduled work gone quiet, and objects nothing loads, fills, reads or activates, worded as inferred), which say what they could not check and point to Data 360 Monitoring Center for run logs.
- **Refresh from the Ask box, with the person in control.** Type "refresh DMOs" (or mappings, streams, transforms, segments, everything) and a card shows what will reload, including what reloads with it, and waits for **Refresh now**. The assistant can offer the same card, but only your click runs it. It works before a model is connected.
- Data streams now keep the outcome of their last run, when they last refreshed, and how they are fed (metadata only, no record counts). Refresh the data streams once to include them in an existing snapshot.

- **Skills.** Written guidance in the open `SKILL.md` format that the assistant can use for a kind of question. Four ship turned off (reviewing an inherited org, documenting a transform, auditing segments and activations, reviewing mapping coverage). Add your own in **Settings > AI assistant > Skills** by choosing a file or folder or pasting text; you read the whole skill and what the checks noticed before it can be turned on, a serious finding needs an explicit "I have read this and trust it", and up to six can be on at once. Start one with the **Skill** pill or `/skill-name`. Answers say which skill guided them. A skill is text only: no script is ever run, it cannot grant a tool, and it cannot make a citation valid. Approval is tied to a checksum, so changed text needs a new approval.
- **A conversation.** Earlier answers stay on screen under the newest (the last four, in memory only), **New conversation**, **Try again** after a failure that a second try can fix, a note on a too-long conversation, copy or download an answer as Markdown, and next questions worked out from the records the answer looked at.
- A record read live from the org now shows as a chip marked **live** that opens its page once the inventory has loaded it. Before, it showed as plain text.
- `npm run eval:ask`: an opt-in evaluation that runs the assistant against your own provider and key and checks the answers with code (19 questions, plus 20 that test when each built-in skill loads). It asks before it spends anything and is never run by tests or CI.

### Changed

- Toggled-on buttons are filled and carry a check mark, not only a colour; the Change Impact gap count carries an icon and words, and is called **Missing links**.
- Mappings, Audiences and Field Trace have their own navigation icons. The sidebar and the mobile drawer fade out when more is below and re-measure when the text size or density changes.
- Two type sizes between the standard steps (13px and 15px) are theme tokens with whole-pixel line heights instead of arbitrary values. Table links no longer override utility classes and widen their hit area only when they are the only link in the cell. The font preload follows the configured base path.
- Loading lines in the transform drawer use one shared loading style.
- The desktop menu scrolls with a slim, rounded scrollbar that stays quiet until the pointer is over it and no longer drags the page behind it. A selected menu item no longer wraps onto a second line ("Data Transform Explorer" did in the comfortable density): the selected marker no longer takes room from the label, labels never wrap, and the menu grows with the text size.

### Fixed

- A literal backtick showed in the Org Connections pairing text, and an empty username showed a hyphen.
- The ERD data-type label is wide enough for common types at 12px.
- A transform's detail no longer waits for the whole inventory to load just to find the API version.
- Stopping a question now stops its transform read instead of leaving it running.
- Reconnecting a model no longer swaps a chosen Claude model for the default, or drops a gateway address, or carries another provider's model name over.
- The model field in Settings can be cleared and retyped, and a model typed there is offered in the picker on Home.
- A rate limit says how long to wait when the provider says.
- Loading a skill is not counted as having checked the org: an answer that only loaded one is still marked unverified.
- The list of live steps no longer reuses a key once it is capped, and the session counter says requests, which is what it counts.

### Security

- The local app is served with a content security policy that lets only its own scripts run (no inline script, no `eval`) and stops anything framing it or changing its base address. This protects a remembered API key from injected script. The packaged-app browser test fails on any violation; it found zod's `new Function` probe, which is now switched off because the browser never parses data with it.

## [Local 0.3.0 and Bridge 0.5.0] — 2026-12-30

DCAT now explains what Data Cloud's own lists and lineage canvas do not, and can answer questions typed into the Ask box.

### Added

- Complement-not-duplicate redesign:
  - **How it works** tab on each transform reads every step
    (filters with their boolean logic, joins, formulas, aggregations, appends,
    selects, type casts, splits, window functions, outputs), with a searchable,
    exportable output-field table and confidence labels (exact, derived,
    unknown). Large transforms are no longer cut at 120 steps.
  - **Field Trace** page follows one field across mappings, transforms,
    KPIs, and audiences, in both directions, with the rule at each hop and an
    honest stop reason where the trail ends.
  - Calculated Insights show their expression and measures; segments show
    their rule as readable conditions. Only definitions are read, never members;
    emails and phone-length numbers in criteria are masked.
  - Question-first Home with entry points phrased as questions, a Model
    coverage panel, and a "what this touches" breakdown in Change Impact.
  - Navigation regrouped into Understand, Catalog, and Workspace. Every page,
    URL, and label is unchanged.
  - **Ask about this org** (local mode only; sends nothing until a model is
    connected, which takes one short form on Home): bring
    your own Anthropic or OpenAI-compatible model (including Ollama and LM
    Studio). DCAT runs seven read-only lookups in the browser and sends only
    their short results; citations are checked against the snapshot, caveats
    are added in code, token use is capped and shown, and the key is held for
    the session unless the user opts to remember it (encrypted). Settings
    shows exactly what was last sent.
  - **Ask is the centrepiece of Home**, on by default in the local app. Asking before a
    model is connected keeps the question and opens a short form (Claude, OpenAI, a model on
    this computer, or another compatible provider); the connection is tested before anything is
    saved. A chat-style composer has model and depth pickers (Quick, Balanced, Thorough).
  - Smarter lookups: names resolve from API names, labels, or close spellings; a miss answers
    "did you mean"; any type can be listed; large objects can be searched by field; a transform
    can be asked about one output field; oversized results are shortened by trimming lists.
  - **Live thinking**: while an answer is worked out, the assistant's own notes and each lookup
    appear as they happen (running, then what was found), and stay with the answer under "How this
    was found".
  - **Readable answers**: tables, SQL and ASCII diagrams in a monospace block with a Copy button, arrow
    chains drawn as a flow of chips, short headings, and quotes, all rendered from a closed set (no
    HTML, no model-supplied links).
  - **More accurate answers**: a model that answers without looking anything up is asked once to check
    the records first; names in code formatting that no lookup returned are flagged; Balanced depth
    (more lookups, fuller answers) is the default.
  - A refreshed look: bundled Inter, calmer elevation, a new icon, and a sidebar that keeps Help
    and About on screen at laptop heights.
  - A final polish pass: roomier navigation (40px rows with space between them at every window
    height, instead of squeezing rows to fit), one radius scale, a 12px minimum for text (11px for the secondary lines inside dense graph nodes),
    whole-pixel line heights and table rows so neighbouring cards never drift by 1px, and graph
    handles hidden from assistive technology. An axe audit of every page in light, dark, and
    midnight themes at phone, tablet, and desktop widths now reports no violations.

### Fixed

- A transform whose fields depend on shared earlier fields no longer takes exponential time and
  memory (a chain of ~22 such steps used to exhaust memory and stop the connector).
- Emails and phone numbers in transform filters and formulas are masked everywhere they are shown,
  exported, or sent to an AI model, matching what SECURITY.md already promised. Ordinary large
  numbers in a definition are no longer masked.
- An unknown join type is no longer described as an inner join; numeric, boolean, and empty filter
  operands are kept; an unreadable condition keeps its number; and a segment branch DCAT cannot
  read marks the rule as partial instead of silently changing who it includes.
- The assistant's session budget is enforced between requests, Stop is never shown as an error,
  an answer in progress is cancelled when you leave the page, and Settings follows "erase all
  local data".
- Snapshots saved by an earlier version are discarded once, so the new transform and definition
  detail appears without a manual refresh.

## [Unreleased]

### Added

- Change Impact Data Space filter moves into the always-visible analysis
  scope controls beside the target picker (with Direction, Depth, and
  Path length), so traversal scope is set before picking a target
  instead of being discovered inside the results filters; the full-screen
  Hide/Show controls toggles in both graph explorers gain proper inset
  padding from the canvas edge (#126).
- Change Impact Analyzer shares the Data Space choice and both graph
  toolbars align: the analyzer's Data Space filter seeds from the shared
  per-org preference (explicit URL values still win) and writes changes
  back; its target picker is now a sticky compact column with segmented
  Direction/Depth controls above a flexing list and a one-line shareable
  link; the ERD toolbar mirrors the Lineage anatomy (Find | Data Space |
  API-name pattern, then feature filters); and both explorers can hide
  their controls in full screen for a near-full-window canvas (#125).
- ERD Explorer fixes: duplicate connectors collapsed (confirmed
  relationships win over inferred duplicates of the same pair and join
  field; mapping/transform flows aggregate into one connector per pair
  listing every carrying flow in its detail), transform flow pairs drawn
  only where known (visual-definition paths or single-input/single-output
  hops — ambiguous multi-input/multi-output transforms are counted under
  the canvas instead of inventing cartesian edges, so medallion chains
  read as one arrow per hop), object-type switches re-run the layout
  instead of mixing two dagre coordinate systems (the overlapping-nodes
  bug), display arrays keep identity across drags and selections and the
  minimap rests while dragging, and Trace modes (Off / Full path /
  Upstream / Downstream, persisted) highlight paths from the selection
  like Lineage (#124).
- Shared Data Space filter: one per-org Data Space choice (persisted in
  this browser per workspace) now filters every inventory explorer — DLO,
  DMO, Mapping (space derived from the target DMO, falling back to the
  source DLO), Data Stream, Data Transform, all Audiences & Profiles tabs
  (Data Action Targets, which carry no space in the API, derive theirs
  from the data actions that use them and say so in their drawer), Data
  Dictionary, the ERD toolbar, and Data Lineage (its older per-page
  preference is retired rather than migrated, so a cleared choice can
  never resurrect). Lists hide rows with no
  recorded space while a space is chosen; the graphs keep them visible.
  Following a link to a specific item clears the choice so the item is
  never hidden, the Dashboard stays org-wide, and the Data Spaces
  catalogue itself is unfiltered by design (#124).
- Data Spaces cards now render at one uniform height: clamped titles and
  descriptions, a fixed-height linked-objects viewport with reserved
  pagination space, and equal grid rows, so paging linked objects (or
  changing pages) never shifts the layout (#124).
- ERD and Lineage draw-all graphs are measurably smoother: dagre layout
  uses the fast tight-tree ranker above the existing soft limits (measured
  ~6.5x faster on wide synthetic graphs with a near-identical bounding
  box; small graphs keep network-simplex), custom node components are
  memoized, display-node/edge mapping preserves object identity for
  unchanged flags, and canvas callbacks are referentially stable. In a
  480-object draw-all harness, ERD pan p95 frame time fell from 66.7ms to
  16.8ms and long frames from 89 to 2; wide-graph lineage mount fell from
  ~11.6s to ~2.7s. `onlyRenderVisibleElements` was evaluated and rejected
  (blank-viewport/remount hazards in this setup), as was an app-wide
  React Compiler enablement (separate scoped spike recommended) (#122).
- Sitewide inventory-page responsiveness: search filtering is deferred
  (`useDeferredValue`) in the object, dictionary, mapping, stream,
  transform, audiences, and impact explorers so typing never blocks on
  filtering, the Data Dictionary and Object/Stream explorers build their
  row sets, search haystacks, and DLO-space indexes once per snapshot
  instead of per keystroke (streams previously resolved data spaces with
  a linear DLO scan per stream), and `DataTable` no longer re-sorts
  unchanged row sets on unrelated renders. Measured on a synthetic
  2,000-object org: dictionary typing p95 133ms → 17ms, streams p95
  83ms → 17ms, DMO explorer mount 2.3s → 1.0s (#122).
- Change Impact Analyzer upgrade: results can be filtered by grounding,
  review group, data space, exact field links, and a shareable `q` search;
  all-paths traversal can be capped at a maximum hop count; results order
  by group, nearest first, name, or grounding; groups collapse; and the
  visible view exports as a Markdown report, CSV, JSON, or plain text (with
  copy-link/copy-summary for change tickets). A "Before you change"
  checklist summarizes exact links, direct impact, inferred links, and gaps
  to clear, and every filter lives in the URL so a copied link reopens the
  same review. The analyzer engine (`analyzeImpact`) gained the matching
  options plus a count summary (including pre-filter scope counts) and
  `impactSnapshotSettled` (#121).
- Lineage large-graph guard and a shared API-name pattern filter for ERD +
  Lineage (#102).
- Colorized bridge and local-connector terminal logs for scanning: dimmed
  timestamp and context labels, cyan source, and a colored level
  (green INFO, bold yellow WARN, bold red ERROR) on any OS terminal, with the
  exact plain text unchanged when output is piped or redirected. `--color` /
  `--no-color`, `FORCE_COLOR`, and `NO_COLOR` control it (#112).

### Fixed

- Sitewide production review 5 (local + hosted), every fix proven by a
  failing test first: a lost relay claim response redelivers read-only
  tasks instead of wedging the slot, a delayed second pairing redemption
  can no longer mint a second agent token, a revoked pairing no longer
  executes tasks (including bridge self-update) when the cancelled check
  reports the revocation, held ack polls cannot skip chunk 0,
  lost-create retries of org.connect/bridge.update return the completed
  result instead of re-executing (polled operations never dedupe), anonymous
  session bootstraps and no-op mode/unpair calls cost zero KV writes,
  transient relay failures report retryable instead of resetting a live
  pairing, unpair revokes pairings that land during it, compatibility
  strings are bounded at ingestion, and bridge setup redeems the pairing
  code before the slow Salesforce CLI install. Locally, stale pages from
  scoped restarts no longer merge into fresh relationship/stream passes,
  an already-closed socket aborts connector work, transform run history
  gets a hard page cap and a byte budget, redaction covers mixed/numeric/
  nested credential arrays, cancelled version probes and CLI status checks
  propagate instead of resolving, the org-login write takes the exclusive
  CLI queue, update handoffs honour shutdown, and Windows shim lookups
  are timeout-bounded. In the web app, Change Impact filter params no
  longer leak onto other pages, Back/Forward moves focus to the new
  page, the freshness chip ages on a tick, retry/save/restore actions
  keep keyboard focus, blocked-storage environments no longer crash ERD
  and Lineage preferences, missing Data Spaces sort last, desktop sort
  headers can return to default order, drawer selections do not resurrect
  after history navigation, dashboard/help navigation uses real links,
  and mobile lists share the desktop pagination reset rules. Exporters
  and graphs: `constructor` cardinality no longer canonicalizes via
  Object.prototype, Change Impact and lineage traces keep converged/
  cross/self edges, ERD connected-only agrees with drawn transform
  flows, duplicate DMOs and unnamed duplicate mappings dedupe without
  loss, Markdown/CSV/SVG outputs escape alias injection, formula
  bypasses, and XML-invalid controls, and lineage graph building is no
  longer quadratic on large orgs. `@dcat-toolkit/dcat` bumped to 0.2.20
  and `@dcat-toolkit/bridge` to 0.4.20 for the next staged releases.
- Final-review follow-ups to the analyzer/graph/inventory performance
  work (#122): the analyzer now derives its filter state, empty branch,
  and exports consistently from the deferred search value (export/copy
  actions disable while a search is still catching up instead of acting
  on the previous query), sole-active filter chips use the focusable
  `aria-disabled` pattern with a screen-reader hint, hidden zero-count
  groups are announced to assistive tech, the total stat reads "Paths
  within hop cap" under a hop cap, mapping deep-links retry scrolling
  until the focused row renders under deferred filtering, `DataTable`'s
  sort memo re-sorts when a column gains or loses `sortValue`, per-
  snapshot indexes key on the consumed family arrays so unrelated
  inventory batches don't rebuild them, haystack lookups compute on miss
  instead of silently excluding rows, and crossing the layout soft
  limit re-applies dagre positions instead of mixing ranker tiers (#123).
- Change Impact Analyzer layout: the "Before you change" checklist now
  sits directly under the summary stats instead of below the filters, the
  filter panel is one compact bar (search, data space, and order on one
  row; zero-count groups hidden), the target picker's direction/depth rows
  are labelled, the total stat reads "Items reviewed" at direct depth
  (it was "All reviewed paths" even when only direct items existed), and
  result cards no longer repeat the evidence chain in prose above the
  steps that already show it (#122).
- Change Impact items now carry their full step-by-step evidence chain
  (previously only the final step survived, so multi-hop results could not
  show how they were reached), gaps inherit the closest reach across both
  directional walks instead of always reading downstream/1-hop, gap items
  on an isolated target anchor at hop 0 instead of being dropped, exports
  disclose the active filters instead of claiming "no dependencies" when
  filters excluded every item, plain-text exports flatten newlines so
  org-controlled labels cannot forge report lines, and Markdown exports
  escape link/image syntax. Snapshot completeness now also covers the
  insights/audiences/profile/action families the analysis depends on, the
  partial-snapshot banner names the unavailable families, and in-flight
  progress on the excluded data-spaces family no longer blocks
  completeness (#121).
- ERD and Data Lineage filter bars rebuilt as one grouped panel each. The
  API-name pattern control previously sat in the same wrapping toolbar row
  as every neighbouring control, with its Clear button, status sentence, and
  secondary toggles as reserved-height phantom rows: the control stood
  ~84px tall on desktop and ~210px on a phone around a single 36px input,
  neighbours floated against the dead space, the pattern input orphaned onto
  its own line at phone width, and activating the filter could re-wrap the
  whole bar. Now the pattern is one joined field (fixed-width operator
  segment, flexible mono input, fixed Clear slot) under a field label; its
  status is a single truncated line on a full-width strip below the field
  row (idle hint when inactive, danger tone at zero matches) that can never
  re-wrap the fields above it; search, Data Space, and the pattern share one
  labelled row at a uniform 36px control height; and certainty/objects/
  cardinality (ERD) or grounding/trace/step-types (Lineage), Connected only,
  arrange/sort, and the canvas view buttons share a divided second row. The
  large-graph guard reuses the same field stacked at fixed heights, and the
  Lineage auto-hidden-kinds summary is now a reserved single line (the first
  manual step-type toggle previously unmounted it and shifted the canvas by
  a measured 44px). Verified by browser measurement: canvas and
  neighbouring-control positions are identical before/after typing a pattern
  on both explorers at desktop and phone widths, with no horizontal overflow
  at 375px.
- Transform visual definitions no longer overlap: Salesforce places step
  cards ~140px apart while the rendered cards are 208px wide, so connectors
  hid under the next card (and generated layouts could arrow backwards).
  The viewer now preserves source layouts that already read cleanly and
  pushes steps only right/down where cards would overlap, guaranteeing a
  visible arrow channel on every link — for live definitions, demo data,
  and snapshots cached by earlier versions alike. The ERD and Data Lineage
  minimaps now show every component: their viewport mask was an opaque
  token that painted over all nodes outside the current viewport, and is
  now a translucent per-theme veil (nodes dimmed outside the viewport,
  full colour inside), with click-to-jump, pan, and zoom unchanged.
  `@dcat-toolkit/dcat` 0.2.10 and `@dcat-toolkit/bridge` 0.4.10 staged
  next. Verified across local, hosted, and demo modes: full unit suite,
  all three Playwright suites (local, hosted, packaged static), packaged
  local demo inventory, hosted Worker rehearsal with a full pairing
  round-trip, and the production hosted check.
- Design pass phases on this branch, each proven by failing tests or browser
  measurements first and landed as its own green commit. Responsive
  completeness: Data Dictionary, every Audiences & Profiles family tab, and
  Org Connections (active and hidden) render phone cards below the md
  breakpoint instead of forcing horizontal scroll through a wide table, with
  full task parity — the shared table sort state now also drives a phone
  sort control. The table's fixed 680px minimum width is gone, so drawer
  sub-tables size to their container. Accessibility structure: exactly one
  h1 per page (the main-content title; the app header title is now plain
  context text, and Org Connections/Help page titles match their nav names),
  full-page loading states render as h1, and directly-nested h3/h4 headings
  (Data Space cards, Help panels, About chapters, command palette) were
  promoted to valid outline levels. Visual consistency at small widths:
  every screen now fits a 320px viewport with no horizontal overflow
  (including a long unbreakable lineage gap label that widened the page),
  and dictionary card links carry finger-sized hit areas without growing
  desktop table rows.
- Strict re-review hardening, again proven test-first: full-page
  error/empty/no-org states keep exactly one h1 after the heading change;
  superseded-generation progress can no longer stick on "running" or leave
  stale families claiming to load; epoch-superseded discovery starts report
  SESSION_EXPIRED so existing recovery layers restart them transparently;
  the bridge lock verifies ownership after acquiring it; the hosted shell
  serves `/index.html` again; Data Space join-key precedence is unified on
  both sides of the join; installer kill reasons survive late error events;
  and the inventory-path loading priority from the merged discovery change
  was integrated and re-verified end to end (all modes).
- Sitewide production review 4 (local + hosted), every fix proven by a failing
  test, executable probe, or browser measurement first. Reported bugs: the
  ERD/Lineage API-name filter no longer jumps the layout when it activates
  (Clear, status, and below-status rows stay mounted at reserved size, and
  the status row no longer widens the toolbar control), `Starts with` is now
  the default name-match operator, and Data Space counts read every
  documented membership shape (`dataspaceInfo`, bare `dataspace`, and
  developer-name-before-label joins) so assigned DMOs/DLOs/streams count.
  Hosted: demo inventory now serves through the progressive session routes
  the web client calls (a fresh demo visit previously failed as "bridge too
  old"); a protocol probe answered without a protocol number reads as
  outdated; a wiped relay DO reports pairing-reset on request polls like its
  sibling operations; the SPA shell answers 404 for missing asset paths,
  revalidates on every load, and hosted responses carry a same-origin CSP;
  the relay deploy workflow also triggers on the core/test-fixtures packages
  the Worker bundles. Data correctness: scoped refreshes keep unscopped
  families' progress in the merged cache; distinct same-named streams from
  different connectors survive producer dedupe; persisted snapshots with
  schema-valid null transform inputs and dev-hub/other org environments are
  no longer dropped or degraded on rehydration. Local connector and bridge:
  a mode or API-version change landing during the version probe supersedes
  that start instead of registering a load in demo mode or reverting the
  saved selection; one caller's disconnect no longer fails joiners sharing
  an inventory drain; org display propagates browser disconnects; a
  foreign-org session id reports SESSION_EXPIRED so the client recovers
  fresh; CLI status re-probes after a transient startup failure; empty
  pairing responses fail cleanly; installer timeouts reject even when the
  killed child closes promptly; the bridge lock waits out a starter that
  has not written its pid yet and verifies lock ownership after acquiring
  it (a lock abandoned empty by a killed starter is reclaimed); the local
  web build lock is pid-owned so slow live builds are never stolen.
  UI/UX: ObjectExplorer
  stats and the Change Impact target count stop presenting loading counts
  as settled; the DLO drawer keys/links duplicate-named streams and
  mappings by their full identity; the org Hide confirmation keeps keyboard
  focus in the row; page status lines reserve their height and the copy
  button reserves its widest label; Markdown exports disclose that they
  contain the full inventory. The bridge self-update tests now run against
  a throwaway home instead of the developer's real bridge lock file.
- Sitewide production review (local + hosted), every fix proven by a failing
  test, executable probe, or browser check first. Hosted relay: a
  claimed-but-cancelled task no longer wedges the relay slot forever (the
  slot frees once the task responds, stores chunks, or expires, and bridges
  answer skipped tasks as `CANCELLED`); `mode.set` is no longer lost when
  the bridge is busy past the stale window (exempt from the last-seen check
  and queued for ten minutes); stored chunks survive the queue deadline for
  a delivery grace and the web client extends its budget as chunks arrive;
  pairing now bounds bridge-supplied CLI/compatibility data before storing
  it in the KV session; unpairing also revokes a token paired concurrently
  while revocation was in flight; the next web relay call waits for the
  previous cancellation to land server-side; the `/api/health` relay probe
  is deadline-bounded and single-flight; a waited-on request overwritten by
  newer work reports `CANCELLED` instead of a bare 404; and hosted text
  sanitization now covers the same credential shapes as the canonical
  bridge redactor. Bridge self-update: the replacement can now take the
  single-instance lock from its named predecessor, the old process cannot
  exit mid-handoff on unref'd timers, and a dead replacement's lock is
  reclaimed by the survivor.
- Discovery and local connector: a scoped family refresh landing mid-page no
  longer duplicates rows (stale cursors are abandoned instead of merging into
  the fresh family); a pinned API version the org does not offer falls back
  to the closest offered version when the probe succeeds; expected-count
  replays get their own page budget; transform-detail and org-connect routes
  propagate browser disconnects to CLI work; relationship derivation and
  dedupe are cached between pages whose inputs did not change; zero-row
  snapshots whose warnings exceed the relay cap now deliver warning-only
  chunks instead of zero chunks; credential redaction covers dotted keys and
  array-valued secrets and transform schedule raw metadata is sanitized;
  org-list dedupe prefers the richer duplicate entry; skipped mapping rows
  are counted and warned; and a shared-read failure phrased as a numeric 401
  with an expired token now correctly falls back to serial reads.
- Web UI/UX: desktop explorers no longer show the mobile list's orphaned
  pagination bar; erasing (or the crash-screen clear) preserves the cross-tab
  cache-clear epoch so another tab cannot resurrect erased metadata; focus
  is rescued when guard panels lift, empty-state actions fire, and tab-panel
  controls switch tabs; the confirm dialog's busy state keeps focus inside
  the modal; persisted snapshots with rows explorers dereference
  unconditionally (provenance, transform input/output lists, relationship
  endpoints, capability messages) are dropped and refetched instead of
  crashing on every reload; lineage Zoom/Fit/Auto-layout disable behind the
  large-graph guard; the DLO/DMO Fields statistic shows `—` while objects
  load; saving an API version with no org selected says so instead of
  reporting a refresh failure; the command palette ranks exact API-name
  matches first so they survive the result cap; and duplicate-named
  streams/DMOs merge into single lineage/ERD nodes with unique ids.
- Exports and builds: Markdown cells escape backslashes, carriage returns,
  and raw HTML across the inventory, lineage, dictionary, and object-detail
  exports; the Mermaid ERD foreign-key detection matches the canvas
  (label-aware, tiered); ERD transform flow pairings are labelled inferred
  (mappings stay confirmed); ERD and lineage SVG exports draw
  self-relationships as loops and separate parallel edges; `build:pages`
  refuses a wrong-mode (local-behaviour) web bundle; `npm run check:hosted`
  now round-trips a real `org.list` operation through the relay; CI runs the
  unit suite on Windows; and the lockfile picks up the `minimatch` security
  fix. `@dcat-toolkit/dcat` bumped to 0.2.7 and `@dcat-toolkit/bridge` to
  0.4.7 for the next staged releases.
- Hosted pairing failed in production (`Bridge relay unavailable`) because the
  Pages site and the separately deployed relay Durable Object Worker had
  drifted: the site required the pairing-claim endpoint, but the DO Worker
  still ran the previous release. The DO now reports a protocol level
  (`/api/health` → `relay`), a stale DO fails pairing with
  `BRIDGE_RELAY_OUTDATED` without consuming the pairing code, a
  `Deploy relay Worker` workflow redeploys the DO Worker on hosted changes
  and verifies pairing end to end (`npm run check:hosted`), and
  `npm run worker:deploy` now targets the production Worker script Pages
  binds to instead of the standalone local config.
- Sitewide production review (local + hosted), every fix proven by a failing
  test or browser check first. Hosted: a pairing code can now be redeemed
  only once even under concurrent requests (atomic claim in a Durable Object
  keyed by code), unauthenticated mutating posts no longer mint KV-backed
  sessions and garbage session ids/pairing codes are rejected before any KV
  lookup, chunked-result retries no longer reset delivery and completed
  chunked reads keep their chunked identity, the dead pair-recovery branch
  and dead pairing codes are fixed, concurrent session writes reload before
  saving, token revocation retries non-OK relay answers, bridge-supplied
  CLI/error text is redacted and bounded at ingestion, abandoned relay
  Durable Objects are wiped by alarm at session expiry, and npm version
  comparison understands prereleases and `v` prefixes.
- Locally: stopping or updating the bridge now stops its discovery sessions
  (previously they kept spawning CLI calls in the stopped process), the
  bridge signal reaches login, org list, transform, and installer operations,
  a queued-then-aborted discovery start can no longer destroy the live
  session it queued behind, malformed pairing responses are rejected before
  the saved token is overwritten, `mode.set` shares the local route's cache
  epoch discipline, credential redaction covers Basic auth, URL userinfo,
  prefixed keys, and `!`-bearing bearer tails, encoded REST-path traversal
  is rejected, the Windows `npm.cmd` fallback resolves to its Node entry
  point, update handoffs wait for the replacement's first relay poll, a
  second bridge process is refused by lock file, and a second Ctrl+C
  force-exits a wedged bridge.
- Discovery and exports: relay chunks stay within their byte cap even when
  warnings alone exceed it (warnings partition and the browser unions them),
  inferred-relationship derivation is indexed (exact object wins over an
  earlier substring candidate; a 4,000-DMO derivation went from ~2.9 s to
  ~33 ms), transient server failures containing "unsupported" stay retryable,
  a sole unrelated connector connection no longer overwrites a stream's
  named connection, name-only rows dedupe across overlapping scopes, a
  forbidden API-version probe stays `forbidden`, terminally failed families
  no longer claim results are still being retrieved, overlapping
  activation/identity scopes no longer double-count expected totals, CSV
  formula neutralization covers leading whitespace/control characters, and
  Data Transform list rows redact credential-shaped values.
- The web client no longer overwrites the saved org while the org list is
  still loading, survives malformed persisted caches (entry-level validation
  plus an error boundary with a clear-and-reload recovery), shows progress
  for "Continue loading" from a no-data error, keeps focus where navigation
  put it after palette selection, reports Find matches honestly behind the
  large-graph guards, keeps transform detail tabs when a refresh fails,
  distinguishes unnamed duplicate mappings by field-map fingerprint, keeps
  keyboard focus in cleared filters, labels ERD exports as full-graph,
  stops Reset view resurrecting hidden-node positions, uses bridge-computer
  copy in the hosted build, and stops another tab resurrecting cleared
  cached metadata. Publish workflows now pin actions to the same SHAs as CI
  and do not persist checkout credentials. (A lockfile-only `npm audit fix`
  was evaluated and reverted: the Windows-generated lock omits a Linux-only
  optional package and breaks `npm ci` in CI; the remaining findings —
  a low-severity minimatch advisory in production transitives and
  dev-only ws/miniflare/wrangler advisories — are left to Dependabot's
  weekly bumps, which generate the lockfile on GitHub.)

### Changed

- One discovery engine: the batch engine behind `inventory.get` is deleted and
  the operation drains the progressive session to completion (#105). Prepared
  version bumps: app packages 0.2.6, bridge 0.4.6 (tags pending).

### Removed

- The `inventory.get` relay operation, the web's all-at-once fallback, and the
  local `GET .../inventory` route (#104 stage 2). Every published bridge since
  0.1.5 supports session-based loading (verified against the published npm
  bundles); bridges ≤0.1.4, published for a few hours on 2026-11-18, now
  receive a clear "update your bridge" error (`BRIDGE_TOO_OLD`) instead of a
  load. Ships in the same untagged 0.2.6 / bridge 0.4.6 bump.

### Performance

- Inventory families now start in inventory-path order (the Dashboard path:
  spaces, streams, DLOs, mappings, DMOs, transforms, identity, graphs,
  actions, targets, insights, segments, activations, targets) instead of
  endpoint-registration order. `INVENTORY_PATH_FAMILIES` in `@dcat/core` is
  the single source for the Dashboard path, the discovery engine's
  core/optional selection, relay chunk packing, and loading-stage labels.
  Measured page sizes, CLI lane counts, and drain
  caps are unchanged; families still load concurrently per tick.
- Lane-refill scheduling instead of batch barriers in both discovery engines
  (#103): fixture-org batch loading 602 ms → 335 ms and a jittered synthetic
  250-DMO org 5,866 ms → 4,744 ms (progressive), with identical call counts and
  snapshot hashes. Superseded in part by the single-engine change above.

## [0.2.4] — 2026-12-10

`local-v0.2.4` / `bridge-v0.4.4` — sitewide production review (#101), every fix
proven by a failing test or browser check first:

### Fixed

- Hosted `mode.set` no longer cancels itself (the bridge never suspended on
  live→demo) and claimed-but-cancelled relay tasks can no longer be overwritten
  by new work.
- Unauthenticated hosted GETs no longer mint KV-backed sessions; malformed
  agent tokens are rejected before touching a Durable Object; the npm version
  check has a 5 s timeout with negative caching; near-expiry sessions respect
  KV's 60 s TTL floor; revocation retries transient Durable Object failures;
  the side-effecting bridge status check requires the CSRF token.
- Locally, a browser disconnect now genuinely aborts discovery start; closing
  the connector stops background discovery; concurrent cold-cache org /
  inventory / CLI-status reads share one in-flight CLI run; cache writes from
  before a mode switch can no longer resurrect cleared state; demo mode no
  longer spawns the CLI through the bridge executor or CLI refresh.
- Discovery classification understands bare `NOT_FOUND` / `FORBIDDEN` /
  `INSUFFICIENT_ACCESS` codes; batch pagination stops on repeated or over-long
  continuations instead of discarding fetched pages; count gaps without a
  continuation report `partial`; caller cancellation is never retried as
  transient or marked failed; mapping failures emit one correctly-severitied
  warning; connector/transform enrichment honours cancellation; CLI notices on
  stdout no longer poison JSON or error extraction.
- The web client survives throwing/blocked storage and corrupt persisted
  caches; the palette opens the exact duplicate-named stream clicked and
  reports first-load inventory as loading; Settings' compatibility save
  reports a failed refresh; keyboard navigation moves focus to the new page's
  main region; saved ERD/Lineage positions survive filter changes; pagination
  no longer resets when a loading table grows; "Reset saved layouts" confirms
  before deleting.

## [0.2.3] — 2026-12-10

`local-v0.2.3` (bridge unchanged at 0.4.3):

### Added

- Data Transform details warm in the background while inventory loads (#99):
  each arrived transform's detail, run history, and schedule are fetched
  through the same bundle call the drawer uses, progress is reported beside
  the loading families, and warming never delays inventory settlement.
- Release commit bumping the app packages to 0.2.3 so the published local app
  contains the warming change (#100); bridge unchanged.

## [0.2.2] — 2026-12-10

`local-v0.2.2` / `bridge-v0.4.3`:

### Fixed

- Large-org discovery no longer stalls in the relationship-lookup phase:
  queued per-DMO relationship lookups drain continuously within an advance
  instead of one page per tick (#98).
- Settled families whose loaded count is within the server's small-gap
  tolerance of the reported total display the loaded count as the
  denominator instead of presenting a finished family as permanently
  incomplete; the difference remains in snapshot warnings (#98).
- `@dcat-toolkit/dcat` 0.2.2 and `@dcat-toolkit/bridge` 0.4.3 staged
  (#98 release notes).

## [0.2.1] — 2026-12-10

`local-v0.2.1` / `bridge-v0.4.2`:

### Fixed

- Loading states no longer claim settled outcomes: "complete"/"loaded with
  gaps" appears only on terminal discovery states, Dashboard stages stop
  saying "Complete" mid-load, cross-family joins qualify still-loading
  families, and ERD/Lineage empty states distinguish still-loading from
  genuinely empty orgs (#97).

## [0.2.0] — 2026-12-09

`local-v0.2.0` / `bridge-v0.4.0` and `bridge-v0.4.1`:

### Added

- Deferred Data 360 families — Segments, Activations, Activation Targets,
  Identity Resolution, Data Graphs, Data Actions, and Data Action Targets —
  as definitions only in lineage, change impact, dashboard, search, and
  exports (#88, bridge 0.4.0).
- Friendly getting-started guide overhaul and the one-command local app
  (`npx @dcat-toolkit/dcat`) (#89, #91).
- Compact dashboard hero with a horizontal interactive inventory path (#90,
  #92).

### Fixed

- Sitewide user-journey review: deep-link focus cleanup, skip-link focus,
  leaked page params, wrong-path focus redirects, scroll resets, Data Space
  chip deep links, palette fixes, and consistent Hide (not Remove) naming
  (#93).
- Sitewide spacing polish from visual review (#94); stream target badge on
  its own line (#95).
- Local and hosted render one UI (connection diagnostics, Settings, and Org
  Connections share one query/refresh path and neutral copy); local builds
  moved to `apps/web/dist-local` so hosted bundles cannot overwrite or serve
  stale local assets; single persisted-cache version source (#96,
  bridge 0.4.1).

### Dependencies

- `hono` 4.13.23 (#76), `@cloudflare/workers-types` (#78),
  `@tanstack/query-async-storage-persister` (#80),
  `@tanstack/react-query` 5.108.5 (#79), `@vitest/coverage-v8` 5.1.2 (#77).

## [bridge 0.3.0] — 2026-12-09

### Added

- DLO ERD selector, relationship cardinality (canonical `1:1`/`1:N`/`N:1`/
  `M:N` with raw value kept), honest lineage node kinds with `expectedKind:
  null` gaps, and the Calculated Insights family (#87).
- Inventory UI clarity pass and the DLO/DMO explorer pilot (#84); ERD
  relationships join case-insensitively and palette mappings open (#86).

### Changed

- Hosted bridge liveness is actively probed on status check (#72); erasing
  resets bridge pairing (#73); idle bridges are woken before re-pair is
  offered (#75).
- Settings refresh honours explicit status results (#81); a busy bridge stays
  connected on Refresh status (#82); local connector diagnostics are labelled
  as the connector, not a paired bridge, and preview operations in the
  terminal (#83).

### Fixed

- Discovery resumes after timeouts and shrinks oversized Data Transform
  pages (#74).

## [bridge 0.2.2] — 2026-11-27

### Added

- Lookup progress counters and heartbeats expose per-DMO lookup phases (#70).

### Fixed

- Live transform detail, lineage, and run history (#69); bridge status checks
  and self-update reliability (#71).

## [bridge 0.2.1] — 2026-11-27

### Added

- Hosted inventory completion is proven end-to-end and bridge progress copy is
  clarified (#68).

### Fixed

- Hosted status refresh is read-only (#67).

## [bridge 0.2.0] — 2026-11-27

### Fixed

- Inventory loads complete rather than stopping at partial batches, and
  hosted bridge status is actively probed (#64); bridge logs and hosted setup
  state clarified (#65); release commit for bridge 0.2.0 (#66).

## [bridge 0.1.9] — 2026-11-27

### Added

- Render the Salesforce transform canvas with truly incremental loading
  (#59); surface live mappings during DMO pagination (#58).

### Changed

- Bridge settings merged into one place; hosted pairing fixed (#53); detail
  drawer width and settings disclosure motion polished (#60).

### Fixed

- Bridge error recovery is actionable (#54); inventory no longer refetches on
  page navigation (#55); bridge/inventory status copy clarified (#56); large
  transform inventories load progressively (#57); scoped inventory refresh
  sends only relevant families (#61); transform detail stays responsive and
  discovery health accurate (#62); bridge reliability, bounded logging, and
  Org Connection version labels (#63).

## [bridge 0.1.8] — 2026-11-25

### Added

- Salesforce API compatibility is release-resilient: the version setting is
  stored by the bridge and reported through status to both transports (#52).

### Changed

- Hosted relay refactored to a SQLite-backed Durable Object (#50).

### Fixed

- Inventory reliability and progressive refresh (#51); progressive discovery
  made visible and terminal (#43).

### Dependencies

- GitHub Actions group updates (#44); `@fastify/static` 10.1.12 (#45);
  `vitest` 5.1.1 (#46); `@cloudflare/workers-types` (#47);
  `@vitest/coverage-v8` 5.1.1 (#48); `@testing-library/user-event` 14.6.13
  (#49).

## [bridge 0.1.7] — 2026-11-24

### Added

- Progressive loading made honest (no settled claims mid-load) and staged
  bridge publishing via OIDC (#39, #40).

### Fixed

- Bridge publishing uses OIDC only (#41).

## [0.1.x] — 2026-11-18 → 2026-11-24 (initial development, pre-tag)

The first public development cycle, from the initial commit to bridge 0.1.7.
The local app shipped through 0.1.3 in this window; the first `local-v*` tag
is 0.2.0 above.

### Added

- Initial commit: local-first Data Cloud Architect Toolkit — read-only Data
  360 discovery over the Salesforce CLI, Fastify loopback connector, and the
  workbench UI.
- Data Stream Explorer (#5), interactive ERD Explorer canvas (#7), Data
  Lineage Explorer (#12), Change Impact Analyzer (#21).
- Large inventory loads are progressive and resumable (#9); inventory
  persists across reloads (#11).
- Help page rewrite with tab navigation (#13); About DCAT story, presentation
  mode, and SEO-ready paths (#17, #19, deck iterations #23–#35); global
  appearance settings for palette, type, and density (#36, #37).
- Bridge self-update flow; CI pipeline for typecheck, tests, e2e, and builds.
- Settings data controls (clear caches, reset layouts, erase) (#15).

### Changed

- Workbench freshness, exports, navigation, and help polish (#6); app header
  redesigned for clarity and compactness (#23); grouped dependency upgrades
  (#24).
- Stability pass: progressive ERD refresh completes, connector labels
  resolved, joins normalized case-insensitively, dashboard hero polish
  (#20).

### Fixed

- Org login resolves promptly and live inventory steps are gated (#8);
  live inventory startup and discovery health (#10, #14); npm 10 lockfile
  compatibility for Cloudflare Pages; cross-platform CLI shim test.
- Mode switching stabilized and org setup UX finalized (#18); UI consistency
  and WCAG contrast across themes (#16); loading states stabilized (#22);
  mobile org picker width (#25); confirmed app bugs from deck review (#38).
