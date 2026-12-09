# Getting started with DCAT

Welcome. DCAT is a read-only workbench for exploring Salesforce Data 360 metadata. It never asks for your Salesforce password, token, or client secret — Salesforce login always happens in your browser through Salesforce CLI on your own computer.

This guide assumes a brand-new laptop: nothing installed yet. Pick **one** path below, follow it top to bottom, and stop when your path says "You are done". Each step tells you what you should see before moving on.

| Path | Choose it when | Time (first run) | You need |
| --- | --- | --- | --- |
| **A — Hosted** | You want the fastest route to a real org: open the website, run one pairing command. | About 5 minutes | Node.js (below). Salesforce CLI is installed for you. |
| **B — Local** | You want the full app running on your own computer at your own address: run one command, no files to manage. | About 5 minutes | Node.js (below) — the only thing you install by hand. The command itself downloads DCAT for you; you never touch source code. Salesforce CLI only if you connect a real org. |

You do not need both paths. Both include a **Demo** mode with sample data — no Salesforce account needed — so you can look around first either way.

> **Safety in one line:** DCAT reads metadata only. It cannot create, change, deploy, or delete anything in Salesforce, and it never shows customer records. The full model is in [SECURITY.md](../SECURITY.md).

**In this guide:** [Install Node.js](#before-you-start-both-paths-install-nodejs) · [Path A: Hosted](#path-a-hosted-mode-fastest-to-a-real-org) · [Path B: Local](#path-b-local-mode-the-full-app-on-your-computer) · [Cheat sheet](#command-cheat-sheet) · [Troubleshooting](#troubleshooting) · [Updating and removing](#updating)

---

## Before you start (both paths): install Node.js

DCAT and its hosted bridge run on [Node.js](https://nodejs.org/). npm (the command that downloads and runs DCAT) comes with it. This is the only thing you install by hand, in either path — everything after this is one copy-pasted command that does the rest.

1. Install the **LTS** version (the long-term support release — not "Current"):
   - **Windows, easiest:** open PowerShell and run `winget install -e --id OpenJS.NodeJS.LTS`, **or** download the Windows Installer (.msi) from [nodejs.org](https://nodejs.org/en/download) and accept the defaults.
   - **macOS, easiest:** download the macOS installer from [nodejs.org](https://nodejs.org/en/download), **or** if you already use Homebrew: `brew install node`.
   - **Linux:** use the binary download from [nodejs.org](https://nodejs.org/en/download) or your version manager (`nvm install --lts` if you have nvm).
2. **Fully close your terminal and open a new one.** Terminals only pick up newly installed programs when they restart. Skipping this is the number one cause of "command not found" errors.
3. Check that it worked — run both commands in the new terminal:

   ```bash
   node --version
   npm --version
   ```

   You should see version numbers, for example:

   ```text
   v26.14.0
   11.6.2
   ```

   Your exact numbers will differ. Any current LTS (v22.22+, v24.15+, or v26+) and npm 10 or newer is good. If `node` is "not recognized" or "command not found", see [Troubleshooting](#troubleshooting) — it almost always means the terminal was not reopened.

Done. Now pick your path.

---

## Path A: Hosted mode (fastest to a real org)

You use the website at <https://sfdcat.pages.dev/>, plus a small helper program — the *bridge* — that runs on your computer and talks to the website. The bridge connects outbound only: no ports to open, no tunnel to set up.

1. Open <https://sfdcat.pages.dev/> in your browser. You land in clearly labelled **Demo** mode — sample data, nothing real yet. Take ten seconds to look around; you can come back to demo any time.
2. Open **Org Connections** and start **Step 1: Set up SF CLI**.
3. Click to create a pairing code, then copy the command the page shows you. It looks like this, with your site address and code already filled in:

   ```bash
   npx -y @dcat-toolkit/bridge@latest setup --relay <site-url> --code <code>
   ```

   Use the exact command from the page — do not type the `<site-url>` or `<code>` placeholders yourself. **Act quickly: pairing codes expire after 10 minutes.** If yours expires, just create a new code (step 2) and copy the fresh command.

4. Open your terminal (Windows: Start menu → "Terminal" or "PowerShell"; macOS: Cmd+Space → "Terminal") and paste the command.
5. Press Enter and wait. The first run downloads the bridge and installs Salesforce CLI if needed, so it can take a few minutes. When it is ready, the terminal shows the bridge is paired and running.

   **Keep this terminal window open while you use DCAT.** Closing it (or shutting the laptop lid) stops the bridge, and the website will show it as offline. Demo mode keeps working without it.
6. Back on the website, continue with **Step 2: Connect org**: pick an alias (a short nickname like `my-org`), add a sandbox URL only if yours is a sandbox, and finish the Salesforce login in the browser window Salesforce CLI opens. DCAT never sees your credentials.
7. **Step 3: View inventory** starts right away. The header always tells you where you are: `DEMO DATA`, `LIVE · SANDBOX`, or `LIVE · PRODUCTION`. If a Data 360 feature is turned off in your org, DCAT says **Not enabled** — that is information, not an error.

**You are done.** Next time, skip the pairing: reopen the terminal and run

```bash
npx -y @dcat-toolkit/bridge@latest start
```

then use the website as normal. Stop the bridge any time with `Ctrl+C` in its terminal.

---

## Path B: Local mode (the full app on your computer)

### B1. Run one command

No source code to download, no folders to manage, no build step. Open any terminal — Windows: Start menu → "Terminal" or "PowerShell"; macOS: Cmd+Space → "Terminal"; Linux: your usual terminal app — and paste this one command:

```bash
npx -y @dcat-toolkit/dcat@latest
```

The first run downloads the app (about a minute, depending on your connection). When it is ready, the terminal shows:

```text
DCAT connector listening on http://127.0.0.1:3847 (live mode)
```

### B2. Open the app

Open **http://127.0.0.1:3847** in your browser. First visit opens in **Demo mode** (the header says `DEMO DATA`) with the full sample inventory — every explorer works with sample data, so you can learn the app with no Salesforce org at all.

**Keep the terminal open while using DCAT.** Stop the app with `Ctrl+C`. Next time, run the same one command again — it always fetches the latest release, so there is nothing to update by hand.

### B3. (Optional) Connect a real Salesforce org

Skip this entirely if demo mode is all you need. For live data:

1. Install [Salesforce CLI](https://developer.salesforce.com/docs/platform/salesforce-cli/guide/setup.html) — a free Salesforce tool; DCAT is not part of it. (PowerShell/Terminal alternative: `npm install -g @salesforce/cli`.) Then close and reopen your terminal and check with `sf --version`.
2. Log in the same way you would for any Salesforce CLI work — DCAT never collects these credentials:

   ```bash
   sf org login web --alias my-data360-org --set-default
   ```

   Sandbox instead? Add your sandbox URL:

   ```bash
   sf org login web --alias dcat-uat --set-default --instance-url https://mydomain--uat.sandbox.my.salesforce.com
   ```

   Already logged in somewhere else with Salesforce CLI? Your existing orgs appear in DCAT automatically — no need to log in twice.
3. Back in the DCAT browser tab, click **Use live** in the header and select your org. The header confirms with `LIVE · PRODUCTION` or `LIVE · SANDBOX`, and inventory starts loading.

**You are done.** From now on: run the one command from B1, open http://127.0.0.1:3847, click **Use live** when you want real data.

---

## Command cheat sheet

| I want to… | Hosted mode | Local mode |
| --- | --- | --- |
| Start | `npx -y @dcat-toolkit/bridge@latest start` | `npx -y @dcat-toolkit/dcat@latest`, then open http://127.0.0.1:3847 |
| Stop | `Ctrl+C` in the bridge terminal | `Ctrl+C` in the app terminal |
| First-time setup | The Step 1 pairing command from the website | Nothing extra — the start command downloads the app |
| Try sample data | Demo mode on the website | Click **Use demo** in the header |
| Check my setup | Read the bridge terminal output | Read the app terminal output (developers: `npm run doctor`, see the appendix) |

---

## Troubleshooting

Find your symptom. The fix is almost always "reopen the terminal" or "the window that runs DCAT was closed".

| Symptom | Fix |
| --- | --- |
| `'node' is not recognized` / `command not found: node` (same for `npm` or `sf`) | The program is missing, or your terminal predates its installation. Install it (Node: [above](#before-you-start-both-paths-install-nodejs); Salesforce CLI: [B3](#b3-optional-connect-a-real-salesforce-org)), then **fully close and reopen** the terminal and try again. |
| The command warns about `EBADENGINE` | Your Node patch is older than the project's preferred range. Harmless — but updating Node to the latest LTS from nodejs.org removes the warning. Then reopen the terminal and rerun the command. |
| `Port 3847 is already in use` | An earlier DCAT window is probably still running — go to its terminal and stop it with `Ctrl+C`. Or pick a new port: PowerShell `$env:DCAT_PORT=3848; npx -y @dcat-toolkit/dcat@latest` · macOS/Linux `DCAT_PORT=3848 npx -y @dcat-toolkit/dcat@latest`, then open http://127.0.0.1:3848. |
| Pairing code rejected as expired (Path A) | Codes last **10 minutes** and work once. Create a new code in Step 1 and run the fresh command it shows. |
| Website says the bridge is offline (Path A) | Restart the bridge with `npx -y @dcat-toolkit/bridge@latest start`. Also check: is its terminal still open? Is the laptop asleep or off VPN/network? A bridge doing a long inventory load reports as *working*, not offline — give it a minute. |
| Salesforce login window never opened, or I closed it | Nothing is broken and nothing was sent anywhere. Just repeat the login: Step 2 on the website (Path A) or the `sf org login web …` command (Path B), and finish the browser login this time. Double-check sandbox URLs start with `https://`. |
| I logged in, but the header still says `DEMO DATA` | Normal on a first local visit. Click **Use live** in the header and select your org. The header is always honest about which data you are looking at. |
| A feature says **Not enabled** | Your org or user type does not have that Data 360 feature switched on. DCAT labels this plainly instead of pretending the data is empty. |
| The download command fails with a network error | Check your connection, VPN, and proxy rules, then simply run the command again. On a work laptop, some networks block downloads — try on a phone hotspot once to confirm. |
| Something else | Copy the exact error text, plus the last lines of the terminal running DCAT (the app terminal in local mode, the bridge terminal in hosted mode). Then [open an issue](https://github.com/herethesavior/data-cloud-architect-toolkit/issues) with that text — "it doesn't work" without the message cannot be diagnosed. |

---

## Updating

**Hosted bridge:** when a newer bridge exists, Step 1 on the website shows a copyable update command. Run it on the bridge computer, then `npx -y @dcat-toolkit/bridge@latest start` again. If the website offers an in-app update instead, newer bridges install it and reconnect by themselves.

**Local app:** just run `npx -y @dcat-toolkit/dcat@latest` again — it always fetches the newest release, so there is no update step to remember. Your Salesforce CLI logins are untouched.

## Removing DCAT

1. Stop the app or bridge with `Ctrl+C` and close its terminal.
2. Local mode: nothing was installed permanently — `npx` downloads to a temporary cache. Hosted mode: optionally delete the saved pairing at `%USERPROFILE%\.dcat\bridge.json` (Windows) or `~/.dcat/bridge.json` (macOS/Linux).
3. Optional: sign Salesforce CLI out of an org with `sf org logout --target-org <alias>`. DCAT itself stores no Salesforce credentials, so there is nothing else to clean up. Leaving Node.js and Salesforce CLI installed is fine — other tools use them too.

## Appendix: for developers — run from source

You never need this section to use DCAT. It is only for people who want to modify DCAT itself: clone (or download the ZIP of) <https://github.com/herethesavior/data-cloud-architect-toolkit>, open a terminal in the folder, then

```bash
npm run doctor   # checks Node, npm, Salesforce CLI, port, and build state
npm install
npm run build
npm start        # http://127.0.0.1:3847
```

`npm run dev` instead serves an unbuilt development version on http://127.0.0.1:5173. See the [README](../README.md#scripts) for every script.

---

Stuck in a way this guide does not cover? [Open an issue](https://github.com/herethesavior/data-cloud-architect-toolkit/issues) with the exact message you saw. For how DCAT works under the hood, see [ARCHITECTURE.md](ARCHITECTURE.md); for maintainers deploying the hosted site, see [HOSTED_ONBOARDING.md](HOSTED_ONBOARDING.md).
