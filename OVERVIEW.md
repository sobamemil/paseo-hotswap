# HotSwap for Paseo

Pick a primary model and one or more backups. HotSwap can skip an unavailable model before a new chat starts, open a continuation after a limit interrupts a turn, and return when a preferred model recovers.

## Set up a route

1. Connect a provider in **Paseo 0.20.3 or later**. In **Settings → HotSwap**, choose **By tier** (Flagship, Fast, Local), **By role** (Orchestrator, Worker, Reviewer, Local), or **Add group**. Review any detected groups.
2. Arrange backups from top to bottom. Add or edit a model using the dialog and confirm it there. **v0.6.2 auto-saves valid changes** without a separate save button. Group names and descriptions wait 400 ms after typing. If the form shows an error, correct the highlighted value, use **Retry save** when available, or use **Reload settings** to reload the stored values.
3. In **Group options**, decide what happens if every model is unavailable before a chat starts: keep the original model, block creation or try another group. With **Local only**, HotSwap never switches to another group. It does not verify execution location. Put only local models in that group.
4. In the sidebar, open **HotSwap → Test**. Select a configured model to preview a route without generating a reply. The **Models** tab shows remaining quota by window when available. **Activity** records recent switches.

## When a model becomes unavailable

- **Before a turn**: For a new chat, profile or schedule using a grouped model, the router tries the requested model first. It checks pauses, available quota data and optional local HTTP health checks, then considers enabled alternatives in order. Pre-flight checks make no inference calls.
- **During a turn**: Recognized quota, rate, spending, billing or service availability errors can trigger handoff. Overload switching is configurable. HotSwap records the cooldown, rechecks available usage data and looks for a compatible backup. It opens a **new chat** in the same workspace and carries over context. A chain moves forward with up to three handoffs by default, configurable up to five.
- **Finding the continuation**: Select the model above the composer for the route, or choose **Open continuation** in the timeline. The old interrupted chat is archived by default only when safe, not while it has active children, pending permissions or background work.
- **Subagents**: Mid-turn handoffs for subagents and background runs are separate opt-ins. Result relay is enabled by default for handed-off subagents. HotSwap queues a terminal result for the parent, follows a parent handoff, retains the original child ID and attempts delivery once. The redacted result body is capped at 8 KiB.

## Recovery and return

**Refresh usage** checks one group and **Refresh all usage** checks all groups. Since v0.6.0, when Paseo usage checks are enabled, HotSwap also checks cooling models every **4 minutes** without calling a model. Verified recovery may lift quota, weekly, monthly, rate or spending cooldowns early. A failed read is not a recovery signal. Manual pauses stay in place until they expire or you choose **Resume**.

**Return to higher-priority models** is on by default. For chats HotSwap switched, it waits for the current turn to finish before opening a continuation on a recovered higher-priority model. Recently interrupted or unfinished work can resume automatically within 30 minutes, at most once per user turn and three times overall. Completed, older or waiting-for-user chats open idle.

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

## Permission modes

- **Permission parity**: Since v0.6.1, switches and returns carry a permission ceiling. Read-only sessions need a confirmed read-only target. A valid, explicitly configured backup `modeId` such as `bypassPermissions` or `full-access` can exceed the source rank only from a catalog-confirmed top writable mode such as OpenCode `build`. Inherited ceilings and an explicit non-unattended restriction still apply.
- **Same model across tiers**: Since v0.6.5, the same `(provider, model)` can appear in multiple tiers for different roles (for example `bypassPermissions` in an orchestrator tier and `plan` in a reviewer tier). Routing resolves ambiguity by explicit `hotswap.tierId`, exact `modeId`, permission class, then first matching tier, while cooldowns stay shared per `provider::model`.

## Data and billing

- **What moves**: Handoff may send the original system prompt, up to 16 KiB of redacted recent context inline and up to four validated user images (PNG, JPEG, WebP or GIF, 5 MiB each, 10 MiB total) to the replacement provider. Automatic return can also send context and, when resuming work, images. If the target rejects images, HotSwap retries once without them. Common keys, tokens and URIs are masked in context, not guaranteed removed.
- **What stays on disk**: HotSwap reads recent images from `$PASEO_HOME/uploads` and `$PASEO_HOME/paseo-attachments`. Cooldowns, history and optional handoff files live under `$PASEO_HOME/plugin-data/hotswap`. Overflow Markdown is limited to 100 KiB. Handoff files use `0600` permissions and are pruned after 48 hours.
- **What may cost money**: Usage reads and configured loopback HTTP checks (`localhost`, `127.0.0.1` or `[::1]`) require no model turn. Without either signal, a manual refresh can send short read-only probes to eligible cooling models (up to six, three at once). A failed usage read does not trigger a paid refresh probe. Handoff and automatic return can also use availability probes. Provider billing applies to probes and continuations.
- **To limit transfers**: Turn off both mid-turn handoff and automatic return to avoid these automatic context transfers. Avoid manual usage refresh on unmonitored models if you do not want paid probes. To stay with one provider, also check the membership and fallback policy of every group.
