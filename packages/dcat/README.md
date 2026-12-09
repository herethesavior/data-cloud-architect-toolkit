# @dcat-toolkit/dcat

Run the local [DCAT (Data Cloud Architect Toolkit)](https://github.com/herethesavior/data-cloud-architect-toolkit) workbench with one command. No source code to download, no build step:

```bash
npx -y @dcat-toolkit/dcat@latest
```

Then open **http://127.0.0.1:3847** in your browser. Leave the terminal open while you use DCAT; stop it with `Ctrl+C`. Rerunning the command always gets the latest release.

## Requirements

- Node.js 22.12 or newer (with npm). Nothing else is installed globally.
- For live Salesforce orgs: [Salesforce CLI](https://developer.salesforce.com/docs/platform/salesforce-cli/guide/setup.html), signed in with `sf org login web --alias my-org --set-default`. Demo mode needs none of this.

DCAT is read-only: it reads Data 360 metadata through Salesforce CLI on your machine and never asks for a password, token, auth URL, or client secret.

## Options

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `DCAT_PORT` | `3847` | Port the local app listens on (loopback only). |
| `DCAT_DEMO` | `false` | Set to `true` to start in demo mode. |

## Updating and removing

Updating is just rerunning the command above. Removing DCAT is stopping it with `Ctrl+C` — `npx` caches the download ephemerally, and Salesforce CLI sign-ins are yours to keep or remove separately (`sf org logout --target-org <alias>`).

See the repository [Getting Started guide](https://github.com/herethesavior/data-cloud-architect-toolkit/blob/main/docs/GETTING_STARTED.md) for the full walkthrough of both modes, and [SECURITY.md](https://github.com/herethesavior/data-cloud-architect-toolkit/blob/main/SECURITY.md) for the security model.
