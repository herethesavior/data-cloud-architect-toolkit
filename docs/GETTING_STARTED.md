# Get started with DCAT

DCAT shows Salesforce Data 360 metadata in your browser. It is read-only and never asks for your password — Salesforce login always happens in your browser, through Salesforce CLI on your own computer.

Most people should start with **Local**. **Install Node.js first** (2 minutes, below), then follow your path.

| | Local (start here) | Hosted |
| --- | --- | --- |
| What you open | One command, then your browser | The website + one pairing command |
| Best for | Most people — the full app on your own computer | Fastest route to a real org |

Both ways include sample **Demo** data — no Salesforce account needed to look around.

**In this guide:** [Install Node.js](#install-nodejs-first) · [Local](#local-mode-one-command) · [Hosted](#hosted-mode-website--bridge) · [Connect a real org](#connect-a-real-org-inside-the-app) · [If something goes wrong](#if-something-goes-wrong)

---

## Install Node.js first

Node.js is the only thing you install by hand. Everything after this is one copy-pasted command.

1. Install the **LTS** version:
   - **Windows:** PowerShell → `winget install -e --id OpenJS.NodeJS.LTS` (or the installer from [nodejs.org](https://nodejs.org/en/download))
   - **macOS:** the installer from [nodejs.org](https://nodejs.org/en/download) (or `brew install node`)
   - **Linux:** from [nodejs.org](https://nodejs.org/en/download), or `nvm install --lts` if you use nvm
2. **Close your terminal and open a new one** — otherwise it won't find Node. (This fixes most "command not found" errors.)
3. Verify:

   ```bash
   node --version
   npm --version
   ```

   You should see two version numbers (any current LTS is fine).

---

## Local mode: one command

No downloads to unzip, no folders, no building. Open any terminal and paste:

```bash
npx -y @dcat-toolkit/dcat@latest
```

When you see `DCAT connector listening on http://127.0.0.1:3847`, open **http://127.0.0.1:3847**. It starts in Demo mode with sample data.

**Keep the terminal open** while using DCAT; stop with `Ctrl+C`. Run the same command next time — it always gets the latest version.

## Hosted mode: website + bridge

1. Open <https://sfdcat.pages.dev/> — it starts in labelled **Demo** mode.
2. Open **Org Connections → Step 1** and create a pairing code. Copy the exact command shown. **Codes expire after 10 minutes.**
3. Paste it into any terminal and press Enter. First run downloads the bridge and installs Salesforce CLI for you (a few minutes). **Keep that terminal window open** while you use DCAT.
4. Finish in the website: **Step 2** connects your org (see [Connect a real org](#connect-a-real-org-inside-the-app)), **Step 3** shows its inventory.

Every day after: `npx -y @dcat-toolkit/bridge@latest start` in a terminal, then use the website. Stop with `Ctrl+C`.

---

## Connect a real org (inside the app)

You connect your org **in DCAT itself** — no terminal login commands to memorise. (Hosted users: this is the Step 2 from above.)

1. In DCAT, click **Use live** in the header.
2. Open **Org Connections**.
3. **Step 1 — Set up SF CLI.** It should say ready. If it says **SF CLI missing** (local mode only), run the copyable install command shown on that card (one time, a few minutes), then click **Refresh status**.
4. **Step 2 — Connect org.** Type a short nickname (e.g. `my-org`). Add a sandbox URL only if your org is a sandbox. Click **Connect org** and finish the Salesforce login in the browser window that opens.
5. **Step 3 — View inventory.** Your org appears — click **Select**. Done: the header shows `LIVE · PRODUCTION` or `LIVE · SANDBOX`.

Already signed in with Salesforce CLI elsewhere? Your orgs show up automatically — just select yours in Step 3.

If a feature says **Not enabled**, your org doesn't have it switched on. That is information, not an error.

## Everyday commands

| | Local | Hosted |
| --- | --- | --- |
| Start | `npx -y @dcat-toolkit/dcat@latest` | `npx -y @dcat-toolkit/bridge@latest start` |
| Stop | `Ctrl+C` | `Ctrl+C` |
| Sample data instead | **Use demo** in the header | **Use demo** in the header |

## If something goes wrong

| Problem | Fix |
| --- | --- |
| `node` / `npx` not found | Reopen your terminal (see step 2 above). |
| Pairing code expired | Create a new code in Step 1 — codes last 10 minutes. |
| Website says bridge offline | Its terminal was closed or the laptop slept. Rerun the start command. |
| No login window opened | Click **Connect org** again and complete the browser login this time. |
| Port 3847 already in use | Another DCAT is still running — stop it (`Ctrl+C`), or start on a new port: PowerShell `$env:DCAT_PORT=3848; npx -y @dcat-toolkit/dcat@latest` · macOS/Linux `DCAT_PORT=3848 npx -y @dcat-toolkit/dcat@latest` |
| Download fails | Check connection/VPN, then rerun the command. |

Still stuck? Copy the exact error message and the last lines of the DCAT terminal, then [open an issue](https://github.com/herethesavior/data-cloud-architect-toolkit/issues).

## Updating and removing

- **Updates:** local — rerun the command; hosted bridge — Step 1 shows an update command when one exists.
- **Remove:** stop DCAT with `Ctrl+C`. Local mode leaves nothing behind; hosted mode optionally delete `%USERPROFILE%\.dcat\bridge.json` (Windows) or `~/.dcat/bridge.json` (macOS/Linux). Your Salesforce sign-ins stay yours — `sf org logout --target-org <alias>` signs the CLI out.

## Appendix: developers only

Running from source (never needed just to *use* DCAT): clone the repo, then `npm install && npm start` (it builds the local UI first when needed), or `npm run dev` for http://127.0.0.1:5173. `npm run doctor` checks your setup first. See the [README](../README.md#scripts).

---

New here? Start at the top — it takes about five minutes. Deeper background: [Architecture](ARCHITECTURE.md) · [Security](../SECURITY.md)
