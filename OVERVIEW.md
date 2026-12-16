HotSwap automatically switches your Paseo chat to the next backup model when the current one hits a limit or goes offline.

Group your preferred models in priority order (for example **Flagship** with `Claude Opus 5.5`, `GPT-6.3 Astra`, and `Gemini 4 Carbon`, or **Local** with `Qwen4-35B-A3B` on Ollama). Whenever a chat, profile, or schedule uses a model in that group, HotSwap routes by deterministic rules. Pre-flight routing and models with Paseo usage data or local HTTP health checks require zero extra model calls. For models without usage telemetry or a local health URL, HotSwap can send a minimal read-only availability ping before mid-turn handoff or automatic return so exhausted backups are skipped instead of bouncing between failed chats.

## Key capabilities

- **Pre-flight skipping and pre-verified mid-turn handoff**: Checks paused models, Paseo usage data, and optional loopback health checks before starting, using background cache warming with a 1.5s normal budget (6s hard deadline on cooled-down routes). When an entire tier is exhausted, `onAllExhausted: "refuse"` refuses creation with the earliest reset time and records `preflight_refused`. If a quota, rate, monthly limit, HTTP 402 billing/balance exhaustion, catalog failure, or overload error occurs mid-turn (scoped to error and billing context to avoid false positives on prose or `file:line:col` paths), HotSwap pauses the affected model, verifies unmonitored backup candidates with a short background availability ping before switching, and opens a continuation chat in the same workspace.
- **Direct continuation opening and safe archiving**: **Open continuation** jumps straight to the replacement chat in one tap, and actively viewed chats follow handoffs and auto-resumed returns automatically. **Archive interrupted chats after handoff** (`archiveSupersededSession`, enabled by default) archives the failed source chat once its continuation starts, only when idle with no pending permissions, new messages, background tasks, or active child subagents.
- **Multi-hop backup chains**: If backup #2 also hits a limit, HotSwap advances forward (`1 -> 2 -> 3`) up to your configured hop limit (default 3, max 5) without looping back.
- **Automatic return with live check and safe resume**: Enabled by default. For chats HotSwap previously switched, it rechecks higher-priority models after cooldown or quota reset (running a minimal read-only ping with escalating retry backoff when usage telemetry is unavailable), waits for the current turn to finish, and opens a continuation on the best available model. Recently active chats (within 30 minutes) with interrupted, failed, unanswered, or unfinished checklist work resume automatically (capped at 1 per user turn and 3 total). Completed, waiting-for-user, and older chats open idle and wait for your next prompt. Toggle **Return to higher-priority models** in settings to turn it off.
- **Image attachment forwarding**: Carries up to 4 recent user image attachments (`png`, `jpeg`, `webp`, `gif`, max 5 MiB each, 10 MiB total) across mid-turn handoff and auto-resumed automatic return. If the replacement model rejects image inputs, HotSwap retries once without images and appends a text note.
- **Live active-model pill and popover**: Displays the active model above the composer (up to 17 characters) with a rotating ring while running. Hover for the full name or click to inspect the active route, cooldowns, **Resume**, and **Open dashboard**. Switch and cooldown notices still show even if you hide the normal pill.
- **Single-line timeline divider**: Shows the group, switch event, route, and **Open continuation** button on a single line (wrapping cleanly on narrow screens), with a short reason underneath when available.
- **Live dashboard, quota windows, and dry-run test**: View per-window usage (`5h 86% · wk 72%`), exhausted reset times, and offline priority over cached quota. Clearly distinguishes automatic waits (`Retry in ...`) from manual pauses, offers one-tap **Pause model** (with **Resume** for manual pauses), and tests routes without spending quota.
- **Usage refresh and automatic recovery**: **Refresh usage** on each group and **Refresh all usage** at the top re-read live quota and clear automatic cooldowns (quota, rate, monthly, spend limits) once usage has recovered. Models with Paseo usage data are rechecked automatically every 4 minutes, so automatic cooldowns have no manual **Resume** button (manual pauses keep theirs). A manual refresh pings only cooled-down models that have neither usage data nor a health check URL (at most 6, 3 at a time, with a hard deadline), and never after a failed usage read. Mid-turn handoff forces a fresh usage read just before choosing the backup.
- **Subagent result relay**: Queues a handed-off subagent's terminal result back to its parent without interrupting active parent turns. Keeps the original subagent ID across switches, follows the parent's own handoff, attempts delivery once, masks common secrets, and caps text at 8 KB without splitting UTF-8 characters.
- **Inline setting tips**: Click or tap ⓘ beside any option to expand a concise explanation on desktop or mobile.

## Setup

1. Configure at least one provider in Paseo 0.20.3 or later.
2. Open **Settings → HotSwap** and group models **By tier** (`Flagship / Fast / Local`) or **By role** (`Orchestrator / Worker / Reviewer / Local`), or add a group manually. Review detected suggestions, especially local models behind custom providers (common OpenCode cloud routes are recognized even when serving open-weight models).
3. Order your backup models top to bottom, expand **Group options** if you want a fallback group or **Local only**, and save.
4. Optionally add loopback HTTP health check URLs for local model servers, then open **HotSwap** in the sidebar to inspect live status, pause or resume models, or dry-run routes in the **Test** tab.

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

- **Continuation chats**: Handoff opens a new chat in the same workspace with the original title, system prompt, up to 16 KB of redacted recent context inline, and up to 4 recent validated user images (5 MiB each, 10 MiB total). Longer chats write a `0600` overflow Markdown file (up to 100 KB) pruned after 48 hours.
- **Availability pings for unmonitored models**: Models that report Paseo usage telemetry or have a configured local HTTP health check URL are verified without model calls. Models without either signal can receive a minimal read-only background ping (`Reply with OK.`, lowest thinking setting, cached for 60 seconds, and immediately archived) before mid-turn handoff or automatic return under normal provider billing.
- **Permission parity**: Uses the provider's mode catalog to keep read-only chats read-only. Automatic mode selection stays within the source mode's permission rank (`rank <= limit`) and skips candidates that only offer broader permissions or unattended execution, as well as unconfirmed targets for explicit safe (`default`) requests. Configured backup `modeId` overrides also stay within `rank <= limit`, with one narrow exception: when a writable session is already running in its source provider's highest catalog-confirmed mode (for example OpenCode `build`, which has no separate unattended mode), HotSwap honors a valid, catalog-confirmed `modeId` that you explicitly configured on the backup candidate (such as Claude `bypassPermissions` or Codex `full-access`). The original permission ceiling is carried across multi-hop switches and automatic return, so read-only, safe (`default`), explicitly non-unattended, and restricted edit modes on providers that offer higher modes never escalate.
- **Subagents and background agents**: Pre-flight switching applies automatically to all agents. Mid-turn handoff for subagents and background agents stays off by default and can be enabled in **Settings → HotSwap**.
- **Local-only boundary**: **Local only** locks routing inside that group and blocks fallback to other groups. HotSwap does not verify where each model executes, so place only local models inside a **Local only** group.
- **Loopback-only health probes**: Optional health check URLs allow only loopback HTTP addresses (`http://127.0.0.1`, `http://localhost`, `http://[::1]`), such as `http://127.0.0.1:11434/api/tags` for Ollama or `http://127.0.0.1:8080/v1/models` for llama.cpp.

## Data access and privacy

HotSwap reads the Paseo model and mode catalog, Paseo usage data, recent timeline entries, and validated recent user image files inside `$PASEO_HOME/uploads` and `$PASEO_HOME/paseo-attachments` (regular files only, symlinks rejected, `png`/`jpeg`/`webp`/`gif` only, up to 4 images, 5 MiB each, 10 MiB total). Optional local health checks contact only loopback HTTP URLs you configure on `127.0.0.1`, `localhost`, or `::1`.

Cooldowns, recent routing history, optional handoff overflow files, and an empty probe working directory (`probe/`) are stored locally under `$PASEO_HOME/plugin-data/hotswap` with `0700` directory permissions and `0600` file permissions. Redaction masks common API keys, tokens, and URIs, though it cannot guarantee removing every secret.

During a mid-turn handoff, the replacement provider receives redacted recent context, validated recent user image attachments, and the original system prompt under normal provider billing. Automatic return (`autoFailbackEnabled`) is on by default, can write `0600` context files under `$PASEO_HOME/plugin-data/hotswap/handoffs` (pruned after 48 hours), and can send redacted recent context, the original system prompt, and (when auto-resuming interrupted work) recent user image attachments to the recovered higher-priority provider. For models without Paseo usage telemetry or a local health check URL, mid-turn handoff and automatic return can also run a short read-only background availability ping (`Reply with OK.`, immediately archived) under normal provider billing.

To keep context and images strictly on the original provider and avoid background availability pings, disable both mid-turn handoff and automatic return in **Settings → HotSwap**.
