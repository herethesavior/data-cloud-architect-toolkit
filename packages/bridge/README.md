# @dcat-toolkit/bridge

The local outbound agent for [DCAT (Data Cloud Architect Toolkit)](https://github.com/herethesavior/data-cloud-architect-toolkit). It lets the hosted workbench read Data 360 metadata through Salesforce CLI on **your** machine. The bridge opens no inbound port, needs no tunnel, and never asks for a password, token, auth URL, or client secret.

## Requirements

- Node.js 22.12 or newer.
- Salesforce CLI. `setup` installs `@salesforce/cli` globally if it is missing; set `DCAT_SKIP_CLI_INSTALL=1` to skip that step.
- A one-time pairing code from **Org Connections → Step 1** on the DCAT site you want to use.

## Install and pair

```bash
npx -y @dcat-toolkit/bridge@latest setup --relay https://<site-url> --code <pairing-code>
```

`setup` checks Salesforce CLI, pairs this browser session, saves the pairing locally, and starts the agent in the foreground. Leave the terminal open while DCAT is in use. The pairing code is short-lived; create a new one in the site if it has expired.

## Restart later

```bash
npx -y @dcat-toolkit/bridge@latest start
```

`start` reuses the saved pairing. Stop the agent with `Ctrl+C` (or `SIGTERM`); it finishes the current step and exits cleanly.

The bridge stores only the relay origin, agent token, and its own version in `~/.dcat/bridge.json` with mode `600`. It never reads the Salesforce CLI credential store directly. Only nine typed operations are accepted: `cli.status`, `org.list`, `org.connect` (interactive browser login), `inventory.start`, `inventory.status`, `transform.get`, local preference changes (`mode.set`, `compatibility.set`), and `bridge.update`. There is no shell, URL proxy, arbitrary command, or SOQL. Process output is redacted before it is returned to the browser.

## Logging

Every line is one event with an ISO timestamp, level, source, a short message, and `key=value` context:

```text
2026-11-27T15:04:05.123Z INFO  bridge    ready; press Ctrl+C to stop version=0.2.2 cli=2.116.6
2026-11-27T15:04:05.456Z INFO  bridge    cli.status started request=task-1
2026-11-27T15:04:05.498Z INFO  bridge    cli.status finished request=task-1 duration=42ms
2026-11-27T15:04:06.120Z INFO  bridge    org list started request=task-2
2026-11-27T15:04:06.244Z INFO  bridge    org list finished request=task-2 count=3 duration=124ms
2026-11-27T15:04:06.610Z INFO  bridge    org connect started request=task-3 alias=prod-org
2026-11-27T15:04:06.930Z INFO  bridge    org connect finished request=task-3 alias=prod-org duration=320ms
2026-11-27T15:04:07.010Z INFO  bridge    inventory loading started request=task-4 alias=prod-org families=all
2026-11-27T15:04:07.512Z INFO  bridge    inventory loading family=dlos request=task-4 session=7f3c9a1b loaded=12
2026-11-27T15:05:07.640Z INFO  bridge    inventory loading still working family=DMOs phase=relationship-lookups completed=120 pending=180 failed=0 total=300 loaded=300 phaseElapsed=60s elapsed=60s
2026-11-27T15:06:12.880Z INFO  bridge    inventory loading finished state=complete request=task-5 session=7f3c9a1b loaded=58 duration=126s lastPhase=relationship-lookups phaseDuration=60s
```

Levels are `DEBUG`, `INFO`, `WARN`, and `ERROR`. Sources are `bridge`, `installer`, and `updater`. Context fields identify the operation, short request id, duration, retry delay, or repeat count without breaking the sentence. Normal output is bounded so the bridge can run for days without filling a terminal or log file:

- Startup and pairing name the relay, installed bridge version, and Salesforce CLI version.
- One line marks each request as started and another as finished, with a short request id and human-readable duration.
- Hosted actions are named in plain language: `org list` reports how many orgs were found, `org connect` names the alias, and `inventory loading` reports the alias, family scope, active family transitions, and the final state.
- Recoverable failures are `WARN` lines with the retry delay; terminal failures, pairing loss, and undeliverable results are `ERROR` lines that say what to do next.
- The `inventory.status` request itself is `DEBUG`; it runs about once per second, so only family changes, a heartbeat at most once a minute while a family stays active, and the terminal result appear at normal verbosity.
- Repeated failures are summarized at most every five minutes. A quiet gap starts a new failure episode, and recovery is announced once from the next successful request.
- Cancelled requests and updates are reported at normal verbosity with their request id or next step; `--quiet` hides these INFO lines.

In an interactive terminal — Windows Terminal, PowerShell, Command Prompt, VS Code, macOS Terminal, or a Linux shell — each line is colorized so it can be scanned at a glance: the timestamp and the `key` labels in the context are dimmed, the source is cyan, and the level is colored — green `INFO`, bold yellow `WARN`, bold red `ERROR`, dimmed `DEBUG`. Only `WARN` and `ERROR` are bold, so normal lines recede during a long run and a failure stands out by weight as well as hue; `DEBUG` lines (with `--verbose`) dim their message too. The message and the context values keep your terminal's default text color, so they stay readable on light and dark themes, and the level word is always printed — color is never the only signal. When output is piped or redirected to a file (a service manager, `nohup`, `tee`, a log collector), the bridge writes the exact plain text shown above with no color codes, so files stay clean and greppable.

```bash
npx -y @dcat-toolkit/bridge@latest start --verbose   # include polls and progress detail
npx -y @dcat-toolkit/bridge@latest start --quiet     # warnings and errors only
npx -y @dcat-toolkit/bridge@latest start --color     # force color, even when piped to a file
npx -y @dcat-toolkit/bridge@latest start --no-color  # never colorize
```

Color follows the same conventions as Node.js itself: an explicit `--color`/`--no-color` flag wins over `FORCE_COLOR` (set to `1` to force color, `0` to disable), then `NO_COLOR`, `NODE_DISABLE_COLORS`, and `TERM=dumb` disable, and otherwise color applies only to an interactive terminal. `DCAT_BRIDGE_LOG_LEVEL=debug` and `DCAT_BRIDGE_LOG_LEVEL=quiet` do the same for log level on long-running service installs. `--quiet` wins over `--verbose` when both are present, and `--no-color` wins over `--color`. Logs never contain the agent token or credential-shaped values.

`dcat-bridge --help` prints the same options.

## Reliability

- The agent long-polls one outbound HTTPS endpoint; idle polls are held open by the site and only failures use a short backoff.
- Each relay call has a deadline (45 seconds for a long poll), so a stalled socket cannot silently freeze the bridge.
- Completed results are retried a few times if the response POST is dropped. An oversized result is reported to the site as a terminal result for that request; the bridge keeps serving new requests.
- Salesforce CLI commands are bounded by the CLI wrapper: read-only REST GETs run with bounded parallelism (up to 3 at a time, after a per-alias warm-up, with automatic fallback to serial on auth-style failures), and every other command remains serialized. Installer and update commands now have deadlines too, and their captured output is capped.
- Bridges older than the release that added the deferred Data 360 families report those families as unsupported with an "update the bridge" hint in the web app; every other family still loads, and the site keeps offering the update prompt. Hosted users get the new families after the updated bridge is published and installed.
- A revoked pairing stops the agent with an actionable message. A fresh code from the site is required to pair again.

## Updates

When a newer release exists, **Org Connections** shows a copyable command to run on the bridge machine:

```bash
npm install -g @dcat-toolkit/bridge@latest
```

Restart the agent afterwards. Bridges at version 0.1.4 or newer also accept an update requested by the paired site: the agent installs `@latest` and hands off to a detached replacement. If the site does not reconnect after an update, run `start` manually.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `No saved bridge pairing` | Run `setup` with a fresh code from Org Connections. |
| `Salesforce CLI is required` | Install `@salesforce/cli` globally, or remove `DCAT_SKIP_CLI_INSTALL=1` and run `setup` again. |
| `The site reset this bridge pairing` | Pair again; an agent token cannot be revived. |
| `The relay did not respond in time` | Check the bridge machine's network and that the site is reachable; the agent will retry. |
| Site shows the bridge as offline | Check the terminal for errors and restart with `start`. |
| A version is reported as outdated | Run the update command above, then restart the bridge. |

## Published package

`@dcat-toolkit/bridge` is published to npm from `packages/bridge` by the repository's `bridge-vX.Y.Z` tag workflow. Validating a release runs the type check, unit tests, bridge build, and then stages the package for maintainer approval with 2FA. The hosted site always installs `@latest`; use `npm view @dcat-toolkit/bridge version` to see the published version.

See the repository [README](https://github.com/herethesavior/data-cloud-architect-toolkit#readme) for the full security model and hosted setup guide.
