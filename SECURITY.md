# Security Policy and Trust Model

DCAT has two editions with different trust boundaries. The default local CLI edition keeps its security boundary in the loopback Node connector. The hosted edition splits the boundary: a Cloudflare Worker holds browser session metadata, while a Durable Object holds relay state, and a local outbound agent runs Salesforce CLI on the user's machine. Neither edition hosts OAuth or accepts Salesforce credentials.

## Local CLI edition (default)

- **Loopback binding.** The Fastify connector binds to `127.0.0.1` only. It must not be exposed on `0.0.0.0`, a LAN interface, or a tunnel.
- **Same origin.** In normal use, the UI and `/api` are served from the same local origin. During development, Vite proxies `/api` to the connector. No wildcard CORS is configured.
- **Host and Origin validation.** Every request is checked for a loopback Host header. Cross-origin requests must declare a loopback `http://` origin. Other hosts and origins receive HTTP 403, mitigating DNS rebinding and drive-by browser requests.
- **Per-run session token.** A random token is generated when the connector starts. State-changing API calls require it in the `x-dcat-token` header. The browser obtains it from `GET /api/session` through the same-origin proxy. `GET .../inventory?refresh=1` also requires the token because it forces slow CLI discovery; a plain cached GET stays token-free. Tokens are compared in constant time.
- **Fixed command allowlist.** The UI can request only typed operations: CLI status, org list/display, API version discovery, and allowlisted read-only REST paths. There is no generic command, shell, or URL proxy endpoint.
- **No shell.** Child processes are spawned with argument arrays and `shell: false`. On Windows, the Salesforce CLI `.cmd` shim is read only to locate its Node entry point, which is then spawned directly.
- **GET-only REST.** Salesforce REST calls use `GET` only and are restricted to `services/data/...` paths. Aliases are validated against the authenticated org list; object names and paths are validated and encoded.
- **Timeouts and size limits.** Process output is capped and commands are killed after a bounded timeout.
- **Redaction.** Raw CLI output is redacted before it is logged or returned. Access tokens, refresh tokens, auth URLs, bearer values, passwords, client secrets, and similar fields are never displayed or persisted. `sf org display --verbose` is never used.
- **No credential files.** The connector never reads or parses Salesforce CLI credential storage.
- **No record data.** Only configuration and schema metadata are retrieved; no SOQL queries against customer records are performed.
- **Local exports.** Metadata exports stay on the user's machine and must be initiated by the user. Exports can still reveal internal architecture, so treat them as sensitive and do not share them without approval.
- **No telemetry.** No analytics, external storage, or AI service receives org metadata.

## Hosted bridge edition (Cloudflare Worker + local agent)

- **No hosted OAuth and no credential collection.** `/api/auth/*` routes are removed (404). Salesforce login runs locally through `sf org login web` with a validated alias and optional HTTPS instance URL. No username, password, security token, SFDX auth URL, client id, client secret, encryption key, or login URL is sent to the site or stored by DCAT.
- **Outbound-only trust boundary.** The browser owns a session; a separate local agent long-polls the Worker's relay over HTTPS (`/api/relay/poll`) and returns redacted results via `/api/relay/respond`. No inbound connection to the user's machine is opened, and the browser never runs `sf`.
- **Session and CSRF.** A random session id is kept in an HttpOnly, Secure, SameSite cookie and records are stored in the existing `DCAT_SESSIONS` Workers KV namespace. `GET /api/session` returns a per-session CSRF token; mode changes, pairing, unpairing, relay requests, and refreshes require it in `x-dcat-token` and compare it in constant time. Sessions expire (default 30 days, configurable with `SESSION_TTL_SECONDS`).
- **One-time pairing.** A pairing code is bound to one browser session, expires after a short TTL, and is deleted when consumed or when the browser unpairs. Only one agent can pair per browser session; unpairing revokes the agent token in the Durable Object, so stale polls are rejected.
- **Agent tokens and storage.** The agent authenticates relay calls with a random token whose SHA-256 fingerprint derives a Durable Object id, so polling performs no KV lookup. KV holds only the session record (csrf token, mode, pairing metadata) and short-lived pairing codes; the Durable Object holds heartbeats, the current request, claim state, and the latest redacted result. Results larger than 5 MiB are rejected. No store contains Salesforce credentials. There is no shared global org connection.
- **Relay allowlist.** Only `cli.status`, `org.list`, `org.connect`, `inventory.start`, `inventory.status`, `transform.get`, `mode.set`, `compatibility.set`, and `bridge.update` are accepted, validated by schemas, and executed with fixed arguments. There is no arbitrary URL, command, shell, SOQL, or record-data proxy; transform ids are validated and only fixed read paths are used. `mode.set` is scoped to the current hosted session.
- **Redaction.** Credential-shaped values are redacted before CLI output or result payloads are posted back or shown, and the UI replaces technical error detail with plain-language next steps. Only configuration/schema metadata is requested; no customer records are queried.
- **Local agent storage.** The bridge writes only the relay URL, agent token, and version to local config with mode `600`. It does not parse Salesforce CLI credential files or store org credentials.
- **Same origin and demo isolation.** The Worker serves the SPA and `/api/*` from one origin (no wildcard CORS). Demo mode bypasses the relay entirely and uses labelled Worker fixtures; fixture data cannot be labelled Live, and switching modes clears the prior context.
- **No Worker secrets.** No `SF_CLIENT_ID`, `SF_CLIENT_SECRET`, `OAUTH_CALLBACK_URL`, `TOKEN_ENCRYPTION_KEY`, or `SF_LOGIN_URL` is configured or needed.

The local connector never runs in the Worker. Operational controls such as audit logging and a formal retention policy are not part of this scaffold; add them before using the hosted edition for regulated data. See [HOSTED_ONBOARDING.md](docs/HOSTED_ONBOARDING.md) for deployment and user flow.

## Browser metadata cache

Loaded org lists and inventory snapshots are stored in IndexedDB for the current browser origin and expire after 7 days. The persisted cache is an explicit allowlist: session/CSRF tokens, pairing codes and commands, health checks, transform details, and disabled-query placeholders are never written. The cache contains org metadata, so treat shared browsers accordingly; clearing site data removes it.

## Definitions DCAT reads (and what it never reads)

DCAT reads the metadata that *defines* things, never the people or records behind them.

- **Calculated Insights:** the SQL and the formula behind each field are kept, because they are the definition of the KPI. The rows an insight produces are never read.
- **Segments:** the filter rule is kept as plain language plus the fields it reads; the raw criteria JSON is not stored. Segment members, member counts, parameters, and creator or modifier identities are never read or stored.
- **Transforms:** the step definition is read to explain filters, joins, and formulas. No transform output rows are read.
- **Masking:** literals in these definitions that look personal (email addresses, phone-length numbers) are masked before they are stored, shown, or exported. Masking is a safeguard, not a guarantee: a definition can still name a business value, so treat exports as org metadata and share them under your organization's policies.
- **Enforced by tests:** `packages/data360-api/src/projection.test.ts` feeds sentinel values through every normalizer and fails if members, counts, parameters, creator identities, or raw criteria survive.

## AI assistant (bring your own model)

The assistant is available in the local app but **sends nothing until you connect a provider** (connecting, with the notice beside the button, is the agreement; a model on your own computer needs none), and it is **local mode only** (the hosted site's content security policy allows no connections except to itself, so it cannot call a provider).

- **What is sent:** your question, a few lines about the snapshot (counts, data space names), and the short results of read-only lookups run in your browser (names, definitions, link descriptions). To the provider and model you chose, from your browser, directly. Never to DCAT, the relay, or the bridge. The snapshot itself is never sent, and there are no customer records in DCAT to send. You can see the full text of the last request in Settings.
- **Your API key:** held in memory for the session by default. If you choose "remember on this device" it is encrypted with AES-GCM under a non-extractable WebCrypto key and only ciphertext is stored; this protects against a casual storage dump, not against script running in this origin, so leave it off on shared computers. The key is sent only to your provider, is never logged, exported, or placed in the metadata cache (an explicit allowlist), and is scrubbed from error text.
- **Live lookups while the inventory loads:** three of the lookups (describe an object, read a KPI or audience definition, explain a transform) may read **one named record from your org** when the snapshot does not have it yet. This is a fixed list of GET-only Data 360 metadata reads through the Salesforce CLI session DCAT already uses (a data model or lake object, a stream, a calculated insight, a segment, one object's mappings or relationships, a transform's definition). The model cannot name a path, a command or a query: DCAT builds the request from a validated API name, only for a type of metadata that is still loading and that this user can read. The result goes through the same allowlist projection and masking as the inventory (never customer records), is size-capped, and is cached for a minute. At most two such reads run at once per org and four per question. A question that is stopped stops its reads. This works in the local app only.
- **Refreshing is a proposal, never an action the model takes.** One tool, `suggest_refresh`, can name what to reload from a fixed list (no paths, commands or free text that reach a request). It does not run anything: it adds a confirmation card that the page draws, and only the person's click on that card starts the reload. This follows Salesforce's own guidance for agent actions, that approval sits outside the model's reasoning, because an instruction such as "ask first" is only a suggestion that text in the org could talk the model out of. It is offered only in the local app with a connected org, once per answer, and the card says what reloads (including what reloads with it) before asking. Typed commands such as "refresh DMOs" are recognised by DCAT itself with no model involved. A reload is the same read-only fetch as the page's own Refresh button and changes nothing in Salesforce.
- **What the model can do:** call ten read-only lookups (and offer a refresh, above). They run in your browser against the snapshot already loaded, and they never contact the AI provider. One lookup, explaining a transform, may first fetch that transform's detail through DCAT's existing read-only connection (the same request the Data Transform Explorer makes, usually already cached). The model cannot make network requests itself, change anything, run a transform, or read records.
- **Untrusted text:** labels, descriptions, formulas, and rules from the org are treated as data. They are stripped of control characters and shortened before they reach the model, and the instructions tell the model to ignore directions found inside them. A successful injection can at worst produce a wrong answer, which is why every answer lists its sources, verifies its citations against the snapshot (unverifiable ones are marked), and states its limits.
- **Rendering:** model output is shown through a closed set of elements (text, bold, code, lists, verified in-app links). There is no HTML and no model-supplied link target.
- **Provider addresses:** HTTPS only, except `localhost` for a model on your computer; credentials in the URL are rejected.
- **What the overview and health lookups use:** only fields already in the snapshot, plus for each data stream the outcome of its last run (for example SUCCESS), when it last refreshed, and how it is fed. Record counts and the data itself are not collected.
- **Provider terms apply.** Check your provider's retention and data-use terms against your organization's policy.

## Reporting a vulnerability

Please report security issues privately through the repository's security advisory feature rather than opening a public issue. Include reproduction steps and the affected version. Do not include real org credentials or customer data in a report.
