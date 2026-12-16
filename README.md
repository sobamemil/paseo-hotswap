![HotSwap overview](assets/promo/en/01-hero.png)

# HotSwap

HotSwap automatically switches your Paseo chat to the next backup model when the current one hits a limit or goes offline.

Order your models in a group such as **Flagship** (for example `Claude Opus 5.5`, `GPT-6.3 Astra`, `Gemini 4 Carbon`) or **Local** (`Qwen4-35B-A3B` on Ollama). HotSwap checks that order whenever a chat, profile, or schedule uses a model in the group. Pre-flight routing and models with Paseo usage telemetry or local HTTP health checks require zero model calls. For models without usage telemetry or a local health URL, HotSwap can send a minimal read-only availability ping before mid-turn handoff or automatic return so exhausted backups are skipped instead of bouncing between failed chats.

## Gallery

![Live model pill, popover, and timeline divider](assets/promo/en/02-live-pill.png)
*Live active-model pill with rotating running ring, full route popover, and single-line timeline switch divider.*

![Live dashboard, quota windows, and dry-run test](assets/promo/en/03-dashboard.png)
*Per-window quota visibility (`5h` and `wk`), automatic retry countdowns vs manual pauses, and zero-quota route testing.*

![Redesigned 2-row settings and one-click auto-detect](assets/promo/en/04-settings.png)
*One-click grouping By tier or By role, spacious 2-row model cards with inline ⓘ tips, and strict Local only controls.*

![Automatic return on reset, permission parity, and subagent relay](assets/promo/en/05-failback.png)
*Automatic return after quota reset, strict read-only permission parity, and single-delivery subagent result relay.*

## What it does

- **Automatic return with live check & safe resume**: Rechecks higher-priority models for chats HotSwap previously switched (using Paseo usage data, or a short read-only background ping with escalating retry backoff when usage data is unavailable). After the current turn finishes, it opens a continuation on the best available model, automatically resumes recently active unfinished work (within 30 minutes, capped at 1 per user turn and 3 total), and leaves completed or waiting-for-user chats idle. Enabled by default and toggleable via **Return to higher-priority models**.
- **Direct continuation open, auto-follow & safe archiving**: **Open continuation** jumps straight to the replacement chat in one tap, and actively viewed chats follow handoffs and auto-resumed returns automatically. **Archive interrupted chats after handoff** (`archiveSupersededSession`, enabled by default) safely archives the superseded failed chat when idle with no active subagents or background work.
- **Image attachment forwarding**: Carries up to 4 recent validated user images (`png`, `jpeg`, `webp`, `gif`, max 5 MiB each, 10 MiB total) across mid-turn handoff and auto-resumed return, retrying once without images if a text-only model rejects them.
- **Active model pill & route popover**: Shows the active provider and model above the composer (up to 17 characters) with a rotating ring while running. Hover for the full name or click to inspect the route, retry timers, **Resume**, and **Open dashboard**. Switch and cooldown notices remain visible even if you hide the normal pill.
- **Single-line timeline divider**: Displays the group, event, route, and **Open continuation** action on one compact line, with a short reason underneath when available.
- **Pre-flight skipping & pre-verified mid-turn handoff**: Checks manual pauses, Paseo usage data, and optional local server probes before starting, using background cache warming with a 1.5s normal budget (6s hard deadline on cooled-down routes). When an entire tier is exhausted, `onAllExhausted: "refuse"` refuses creation with the earliest reset time and records `preflight_refused`. On quota, rate, monthly limit, HTTP 402 billing/balance exhaustion, catalog failure, or overload errors mid-turn (scoped to error and billing context to avoid false positives on prose or `file:line:col` paths), HotSwap verifies unmonitored backup candidates with a short background ping before switching and steps forward (`1 -> 2 -> 3`, default max 3, up to 5) without looping back.
- **Live dashboard & dry-run test**: Compare per-window remaining quota (`5h 86% · wk 72%`), separate automatic waits (`Retry in ...`) from manual pauses, control any model in one tap, and test fallback routes without spending quota.
- **Usage refresh & automatic recovery**: **Refresh usage** on each group and **Refresh all usage** at the top re-read live quota and lift automatic cooldowns that have already recovered (early resets or paybacks). The same check runs every 4 minutes for cooled-down models with Paseo usage data, so no manual **Resume** is needed for automatic limits (only manual pauses keep one). Models without usage data are never pinged in the background, a failed usage read never counts as recovery, and local servers with a health check URL use only that free check. Mid-turn handoff also forces a fresh usage read just before choosing the backup.
- **Subagent result relay**: Queues a handed-off subagent's terminal result back to its parent without interrupting active turns. Keeps the original subagent ID across switches, follows the parent's own handoff, attempts delivery once, masks common secrets, and caps text at 8 KB without splitting UTF-8 characters.

## Install

Requires Paseo 0.20.3 or later with at least one configured provider.

```sh
paseo plugin add git:sobamemil/paseo-hotswap
```

## Quick start

1. Open **Settings → HotSwap** and group models **By tier** (`Flagship / Fast / Local`) or **By role** (`Orchestrator / Worker / Reviewer / Local`), or create a group manually. Review the detected list, especially local models behind custom providers.
2. Order backup models top to bottom, expand **Group options** for a fallback group or **Local only** if needed, and save.
3. Open **HotSwap** in the sidebar to check live health, pause or resume models, or verify routes in the **Test** tab.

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

Then stack the accounts in one HotSwap tier in order, for example Account 1 → Account 2 → another provider. When Account 1 reaches its limit, HotSwap tries Account 2 next and returns to Account 1 after its quota resets.

## Good to know

- **Continuation chats**: Handoff starts a new chat in the same workspace with the original title, system prompt, up to 16 KB of redacted recent context inline, and up to 4 recent validated user images (5 MiB each, 10 MiB total). Longer chats write a `0600` overflow Markdown file (up to 100 KB) that is pruned after 48 hours.
- **Permission parity**: Uses the provider's mode catalog to keep read-only chats read-only. Automatic mode selection stays within the source mode's permission rank (`rank <= limit`) and skips candidates that only offer broader permissions or unattended execution, as well as unconfirmed targets for explicit safe (`default`) requests. Configured backup `modeId` overrides also stay within `rank <= limit`, with one narrow exception: when a writable session is already running in its source provider's highest catalog-confirmed mode (for example OpenCode `build`, which has no separate unattended mode), HotSwap honors a valid, catalog-confirmed `modeId` that you explicitly configured on the backup candidate (such as Claude `bypassPermissions` or Codex `full-access`). The original permission ceiling is carried across multi-hop switches and automatic return, so read-only, safe (`default`), explicitly non-unattended, and restricted edit modes on providers that offer higher modes never escalate.
- **Subagents & background agents**: Pre-flight switching runs automatically for all agents. Mid-turn handoff for subagents and background agents stays off by default and can be enabled in **Settings → HotSwap**.
- **Local-only groups & loopback probes**: **Local only** blocks fallback to other groups (put only local models inside, as HotSwap does not check where each model runs). Optional local health check URLs only allow loopback HTTP addresses (`http://127.0.0.1`, `http://localhost`, `http://[::1]`).
- **Privacy, billing & automatic return**: Mid-turn handoff sends redacted recent context, validated recent user image attachments from `$PASEO_HOME/uploads` or `$PASEO_HOME/paseo-attachments`, and the original system prompt to the replacement provider under normal billing. Common keys, tokens, and URIs are masked, though redaction cannot guarantee removing every secret. Automatic return (`autoFailbackEnabled`, enabled by default) can also write `0600` context files under `$PASEO_HOME/plugin-data/hotswap/handoffs` (pruned after 48 hours) and send redacted context, the original system prompt, and (when auto-resuming interrupted work) recent user images to the recovered higher-priority provider. For models without Paseo usage data or a local health URL, mid-turn handoff and automatic return can also run a short read-only background availability ping (`Reply with OK.`, immediately archived) under normal provider billing. To keep context and images strictly on the original provider and disable background availability pings, turn off both mid-turn handoff and automatic return in **Settings → HotSwap**.

## Documentation

- [English overview](OVERVIEW.md)
- [한국어 설명](OVERVIEW.ko.md)

## Local development

```sh
npm install && npm run check
```

## License

[MIT](LICENSE)
