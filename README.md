<p align="center">
  <img src="assets/promo/en/01-hero.png" alt="HotSwap: route from a capped account to the next available one" width="100%">
</p>

<h1 align="center">HotSwap</h1>
<p align="center"><strong>When a model hits its limit, continue on a backup in Paseo and return when capacity recovers.</strong></p>

<p align="center">
  <img alt="HotSwap v0.6.7" src="https://img.shields.io/badge/HotSwap-v0.6.7-ffb533?style=flat-square">
  <img alt="Paseo ≥ 0.20.3" src="https://img.shields.io/badge/Paseo-%E2%89%A5%200.20.3-30343d?style=flat-square">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/License-MIT-218566?style=flat-square"></a>
</p>

<p align="center"><a href="README.md">English</a> | <a href="README.ko.md">한국어</a></p>

## Quick start

Requires **Paseo 0.20.3+** and a configured provider. Set up at least two usable model or account entries for a fallback.

```sh
paseo plugin add git:sobamemil/paseo-hotswap
```

1. In **Settings → HotSwap**, group models **By tier**, **By role**, or **Add group** manually. HotSwap starts with no groups.
2. Put your backups in priority order. Changes **auto-save in v0.6.2**. Group name and description changes wait 400 ms after typing. If saving fails, check the error, then use **Retry save** when available or **Reload settings** to load the stored values.
3. Open **HotSwap → Test** in the sidebar. Select a model in the group to preview its route without starting a model turn. Try pausing the first choice, test again, then resume it.

## How switching works

```mermaid
flowchart TD
    A["Start a chat"] --> B{"Requested model available?"}
    B -->|Yes| C["Use requested model"]
    B -->|No| D["Check backups in order"]
    D -->|Compatible backup| E["Start on backup"]
    D -->|None| F["Apply group policy"]
    C -->|Limit during turn| G{"Eligible backup verified?"}
    E -->|Limit during turn| G
    G -->|Yes| H["Open a continuation chat"]
    G -->|No| I["Report no available backup"]
    H --> J["Check higher-priority models"]
    E --> J
    J -->|Recovered and turn finished| K["Return in a new continuation"]
```

A healthy requested model stays selected. If all options are exhausted before a chat starts, **Group options** lets you keep the original model, block creation or try another group. A mid-turn handoff creates a **new chat in the same workspace**, not a live model swap in the old chat.

## Gallery

Illustrated examples with sample models, accounts and usage. Open any image for the full view.

| [![See which model took over](assets/promo/en/02-live-pill.png)](assets/promo/en/02-live-pill.png) | [![Refresh usage across accounts](assets/promo/en/03-dashboard.png)](assets/promo/en/03-dashboard.png) |
| :--- | :--- |
| See which model took over | Refresh usage across accounts |

| [![Reorder models with auto-save](assets/promo/en/04-settings.png)](assets/promo/en/04-settings.png) | [![Return in read-only mode](assets/promo/en/05-failback.png)](assets/promo/en/05-failback.png) |
| :--- | :--- |
| Reorder models with auto-save | Return in read-only mode |

## Multi-account setup

Give each account its own provider entry in `~/.paseo/config.json` and a distinct label such as `Codex (Work)`. Starting in v0.5.0, HotSwap keeps the accounts separate in labels, usage checks, and suggested groups.

For Codex or Claude, derive the second account with `extends` and point it at its own home directory:

```json
{
  "providers": {
    "codex-2": {
      "extends": "codex",
      "label": "Codex (Work)",
      "env": { "CODEX_HOME": "~/.codex-work" }
    },
    "claude-2": {
      "extends": "claude",
      "label": "Claude (Work)",
      "env": { "CLAUDE_CONFIG_DIR": "~/.claude-work" }
    }
  }
}
```

For Antigravity, name the custom provider `better-paseo-antigravity-<name>` without `extends`, for example `better-paseo-antigravity-work` with the label `Antigravity (Work)`. That naming alone does not isolate credentials. The wrapper behind the provider must use its own OS keychain entry or profile so the second account does not reuse the first account sign-in.

Then stack the accounts in one HotSwap tier in order, for example Account 1 → Account 2 → another provider. When Account 1 reaches its limit, HotSwap tries Account 2 next and can return to Account 1 after recovery if automatic return is enabled.

## Good to know

### Quotas and recovery

- **Refresh usage** checks one group. **Refresh all usage** checks every group. Since v0.6.0 an automatic recheck runs every **4 minutes** for cooling models when Paseo usage checks are on. It does not make model calls. An unsuccessful usage read is not proof of recovery, and manual pauses stay in effect.
- **Automatic return** is on by default for switched chats. After the current turn ends, recent unfinished work may resume automatically (within 30 minutes, once per user turn, three times total). Older, completed or waiting-for-user chats open idle.

### Permissions and data

- **Permission parity**: Since v0.6.1, switches and returns carry a permission ceiling. Read-only sessions need a confirmed read-only target. A valid, explicitly configured backup `modeId` such as `bypassPermissions` or `full-access` can exceed the source rank only from a catalog-confirmed top writable mode such as OpenCode `build`. Inherited ceilings and an explicit non-unattended restriction still apply.
- **Same model across tiers**: Since v0.6.5, the same `(provider, model)` can appear in multiple tiers for different roles (for example `bypassPermissions` in an orchestrator tier and `plan` in a reviewer tier). Routing disambiguates by explicit `hotswap.tierId`, exact `modeId`, permission class, then first matching tier, while sharing cooldowns per `provider::model`.
- **Local only** blocks fallback to other groups. It does not verify where a model runs. Include only local models in that group.
- **Context and costs**: A continuation can send the original system prompt, partially redacted recent history and up to four recent images to a different provider. Redaction is not a privacy guarantee. A manual usage refresh, mid-turn handoff or automatic return may use a billable availability check for models without telemetry or a local health URL. [Data and billing details](OVERVIEW.md#data-and-billing).

### Agents and notifications

- See the active model above the composer. Open the pill to inspect the route, or use **Open continuation** in the timeline.
- Subagent and background handoffs are off by default. If enabled, a handed-off subagent can relay its final result back to the parent without interrupting an active turn.

[Full guide](OVERVIEW.md) · [한국어 가이드](OVERVIEW.ko.md) · [MIT license](LICENSE)

## Local development

```sh
npm install
npm run check
```
