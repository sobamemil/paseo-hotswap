HotSwap automatically switches your Paseo chat to the next backup model when the current one hits a limit or goes offline.

Group your preferred models in priority order (for example **Flagship** with `Claude Opus 5.5`, `GPT-6.3 Astra`, and `Gemini 4 Carbon`, or **Local** with `Qwen4-35B-A3B` on Ollama). Whenever a chat, profile, or schedule uses a model in that group, HotSwap routes by deterministic rules with zero extra model calls.

## Key capabilities

- **Pre-flight skipping and mid-turn handoff**: Checks paused models, Paseo usage data, and optional loopback health checks before starting. If a quota, rate, monthly limit, or overload error occurs mid-turn, HotSwap pauses the affected model and opens a continuation chat in the same workspace.
- **Multi-hop backup chains**: If backup #2 also hits a limit, HotSwap advances forward (`1 -> 2 -> 3`) up to your configured hop limit (default 3, max 5) without looping back.
- **Automatic return after quota reset**: Enabled by default. For chats HotSwap previously switched, it rechecks higher-priority models, waits for the current turn to finish, opens a continuation on the best available model, and waits for your next prompt. Toggle **Return to higher-priority models** in settings to turn it off.
- **Live active-model pill and popover**: Displays the active model above the composer (up to 17 characters) with a rotating ring while running. Hover for the full name or click to inspect the active route, cooldowns, **Resume**, and **Open dashboard**. Switch and cooldown notices still show even if you hide the normal pill.
- **Single-line timeline divider**: Shows the group, switch event, route, and **Open continuation** button on a single line (wrapping cleanly on narrow screens), with a short reason underneath when available.
- **Live dashboard, quota windows, and dry-run test**: View per-window usage (`5h 86% · wk 72%`), exhausted reset times, and offline priority over cached quota. Clearly distinguishes automatic waits (`Retry in ...`) from manual pauses, offers one-tap **Pause model** and **Resume**, and tests routes without spending quota.
- **Subagent result relay**: Queues a handed-off subagent's terminal result back to its parent without interrupting active parent turns. Keeps the original subagent ID across switches, follows the parent's own handoff, attempts delivery once, masks common secrets, and caps text at 8 KB without splitting UTF-8 characters.
- **Inline setting tips**: Click or tap ⓘ beside any option to expand a concise explanation on desktop or mobile.

## Setup

1. Configure at least one provider in Paseo 0.20.3 or later.
2. Open **Settings → HotSwap** and group models **By tier** (`Flagship / Fast / Local`) or **By role** (`Orchestrator / Worker / Reviewer / Local`), or add a group manually. Review detected suggestions, especially local models behind custom providers (common OpenCode cloud routes are recognized even when serving open-weight models).
3. Order your backup models top to bottom, expand **Group options** if you want a fallback group or **Local only**, and save.
4. Optionally add loopback HTTP health check URLs for local model servers, then open **HotSwap** in the sidebar to inspect live status, pause or resume models, or dry-run routes in the **Test** tab.

## Good to know

- **Continuation chats**: Handoff opens a new chat in the same workspace with the original title, system prompt, and up to 16 KB of redacted recent context inline. Longer chats write a `0600` overflow Markdown file (up to 100 KB) pruned after 48 hours.
- **Permission parity**: Uses the provider's mode catalog to keep read-only chats read-only. Automatic mode selection skips candidates requiring broader permissions or unattended execution. Review explicit mode overrides for writable chats.
- **Subagents and background agents**: Pre-flight switching applies automatically to all agents. Mid-turn handoff for subagents and background agents stays off by default and can be enabled in **Settings → HotSwap**.
- **Local-only boundary**: **Local only** locks routing inside that group and blocks fallback to other groups. HotSwap does not verify where each model executes, so place only local models inside a **Local only** group.
- **Loopback-only health probes**: Optional health check URLs allow only loopback HTTP addresses (`http://127.0.0.1`, `http://localhost`, `http://[::1]`), such as `http://127.0.0.1:11434/api/tags` for Ollama or `http://127.0.0.1:8080/v1/models` for llama.cpp.

## Data access and privacy

HotSwap reads the Paseo model and mode catalog, Paseo usage data, and recent timeline entries. Optional local health checks contact only loopback HTTP URLs you configure on `127.0.0.1`, `localhost`, or `::1`.

Cooldowns, recent routing history, and optional handoff overflow files are stored locally under `$PASEO_HOME/plugin-data/hotswap` with `0700` directory permissions and `0600` file permissions. Redaction masks common API keys, tokens, and URIs, though it cannot guarantee removing every secret.

During a mid-turn handoff, the replacement provider receives redacted recent context and the original system prompt under normal provider billing. Automatic return (`autoFailbackEnabled`) is on by default, can also write `0600` context files under `$PASEO_HOME/plugin-data/hotswap/handoffs` (pruned after 48 hours), and can send redacted recent context and the original system prompt to the recovered higher-priority provider.

To keep context strictly on the original provider, disable both mid-turn handoff and automatic return in **Settings → HotSwap**.
