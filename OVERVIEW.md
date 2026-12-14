HotSwap automatically switches your Paseo chat to the next backup model when the current one hits a limit or goes offline.

Put comparable models into a group like **Flagship** (`Model 1 -> Model 2 -> Model 3`). Keep using your normal chats, profiles, and schedules with no separate Auto model and no extra model calls.

## What it does

- **Skip unavailable models before starting**: Checks paused models, Paseo usage data, and optional local server health checks so new runs start on a healthy model.
- **Continue interrupted chats in the same workspace**: Waits on the affected model after quota, rate, monthly limit, or overload errors and opens a continuation chat on the next model.
- **Chain multiple backups**: If backup #2 also hits a limit mid-turn, HotSwap steps forward (`1 -> 2 -> 3`) up to your configured limit (default 3, max 5) without looping back.
- **Live dashboard, pause/resume, and dry-run test**: Inspect group health with collapsible model lists, clearly distinguish automatic waits (`Retry in ...`) from manual pauses, use **Pause model** or **Resume** in one tap, and test routing without spending quota.

- **Quota by window**: Model rows show labels such as `5h 48% · wk 79%`. Exhausted windows show reset times, and offline or unavailable status takes priority over cached quota.
- **Setting tips**: Click or tap the ⓘ beside a setting to open a short explanation. Tips are collapsed by default on desktop and mobile.
- **Parent result relay**: HotSwap queues the terminal result of a handed-off subagent without interrupting its parent. It preserves the original subagent ID across switches, follows the parent's handoff, attempts delivery once, masks common secrets, and limits the text to 8 KB without splitting a UTF-8 character.

## Setup

1. Configure at least one provider in Paseo 0.20.3 or later.
2. Open **Settings → HotSwap** and auto-detect model groups in one click either **By tier** (`Flagship / Fast / Local`) or **By role** (`Orchestrator / Worker / Reviewer / Local`), or create a group manually. Order your models, expand **Group options** if you need a fallback group or **Local only**, then save.
3. Optionally add loopback HTTP health check URLs for local model servers, then open the **HotSwap** dashboard to check status, use **Pause model** or **Resume**, or test routes.

## Good to know

- **Continuation opens a new chat**: Handoff starts a new chat in the same workspace with the original title, system prompt, and up to 16 KB of redacted recent context inline. Longer chats write a `0600` overflow Markdown file (up to 100 KB) that is pruned after 48 hours.
- **No permission escalation**: Read-only (`plan`) or interactive chats never move to a broader or unattended mode on another provider. Candidates without a safe matching mode are skipped.
- **Subagents and background agents**: Pre-flight switching runs automatically for all agents, while mid-turn handoff for subagents and background agents stays off by default (you can enable either in **Settings → HotSwap**).
- **Local-only group boundary**: Turning on **Local only** locks routing inside that group and blocks fallback to other groups. HotSwap does not check where each model runs, so put only local models in a **Local only** group.
- **Loopback-only local health checks**: Optional health check URLs only allow loopback HTTP addresses (`http://127.0.0.1`, `http://localhost`, `http://[::1]`), such as `http://127.0.0.1:11434/api/tags` for Ollama or `http://127.0.0.1:8080/v1/models` for llama.cpp.

## Data access and limits

HotSwap reads the Paseo model and mode catalog, Paseo usage data, and recent timeline entries. Optional local health checks contact only loopback HTTP URLs you configure on `127.0.0.1`, `localhost`, or `::1`.

Cooldowns, recent routing history, and optional handoff overflow files are stored locally under `$PASEO_HOME/plugin-data/hotswap` with `0700` directory permissions and `0600` file permissions. Redaction masks common API keys, tokens, and URIs, though it cannot guarantee removing every secret.

During a mid-turn handoff, the replacement provider receives the redacted recent context and the original system prompt, and normal provider charges apply. Turn off mid-turn handoff in **Settings → HotSwap** if context must stay on the original provider.
