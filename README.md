<p align="center">
  <img src="assets/icon.png" alt="HotSwap icon" width="72" />
</p>

# HotSwap

HotSwap automatically switches your Paseo chat to the next backup model when the current one hits a limit or goes offline.

Put comparable models into a group like **Flagship** (`Model A -> Model B -> Model C`). Keep using your normal chats, profiles, and schedules with no separate Auto model and no extra model calls.

## Screenshots

![HotSwap status dashboard](assets/screenshot-status-en.png)
*Live group status, retry countdowns (`Retry in ...`) vs manual pauses, and quick Pause model or Resume controls.*

![HotSwap tier settings](assets/screenshot-settings-en.png)
*Auto-detected model groups, ordered backup models first, and collapsible Group options.*

## What it does

- **Skip unavailable models before starting**: Checks paused models, Paseo usage data, and optional local server health checks so new runs start on a healthy model.
- **Continue interrupted chats in the same workspace**: Waits on the affected model after quota, rate, monthly limit, or overload errors and opens a continuation chat on the next model.
- **Chain multiple backups**: If backup #2 also hits a limit mid-turn, HotSwap steps forward (`1 -> 2 -> 3`) up to your configured limit (default 3, max 5) without looping back.
- **Live dashboard, pause/resume, and dry-run test**: Inspect group health with collapsible model lists, clearly distinguish automatic waits (`Retry in ...`) from manual pauses, use **Pause model** or **Resume** in one tap, and test routing without spending quota.

- **Quota by window**: Model rows can show `5h 48% · wk 79%`. Exhausted windows stand out with their reset times. Offline or unavailable status takes priority over cached quota.
- **Setting tips**: Tap or click the ⓘ beside a setting to show a short explanation. Tips stay collapsed on mobile and desktop until opened.
- **Results back to the parent**: After a subagent is handed off, HotSwap queues its terminal result for the parent without interrupting the parent's turn. It keeps the original subagent ID across switches, follows the parent's own handoff, attempts delivery once, masks common secrets, and caps the text at 8 KB without splitting a UTF-8 character.

## Install

Requires Paseo 0.20.3 or later with at least one configured provider.

```sh
paseo plugin add git:sobamemil/paseo-hotswap
```

## Quick start

1. Open **Settings → HotSwap** and auto-detect model groups in one click either **By tier** (`Flagship / Fast / Local`) or **By role** (`Orchestrator / Worker / Reviewer / Local`), or create a group manually.
2. Order your backup models from top to bottom, expand **Group options** if you need a fallback group or **Local only**, and save.
3. Open **HotSwap** in the sidebar to check live status, use **Pause model** or **Resume** on any model, or test routes in the **Test** tab.

## Good to know

- **Continuation opens a new chat**: Handoff starts a new chat in the same workspace with the original title, system prompt, and up to 16 KB of redacted recent context inline. Longer chats write a `0600` overflow Markdown file (up to 100 KB) that is pruned after 48 hours.
- **No permission escalation**: Read-only (`plan`) or interactive chats never move to a broader or unattended mode on another provider. Candidates without a safe matching mode are skipped.
- **Subagents and background agents**: Pre-flight switching runs automatically for all agents, while mid-turn handoff for subagents and background agents stays off by default (you can enable either in **Settings → HotSwap**).
- **Local-only group boundary**: Turning on **Local only** blocks fallback to other groups. HotSwap does not check where each model runs, so put only local models in a **Local only** group.
- **Loopback-only local health checks**: Optional health check URLs only allow loopback HTTP addresses (`http://127.0.0.1`, `http://localhost`, `http://[::1]`), such as `http://127.0.0.1:11434/api/tags` for Ollama or `http://127.0.0.1:8080/v1/models` for llama.cpp.
- **Privacy and billing**: Mid-turn handoff sends redacted recent context and the original system prompt to the replacement provider under normal provider billing. Common keys, tokens, and URIs are masked, though redaction cannot guarantee removing every secret, so turn off mid-turn handoff if context must stay on one provider.

## More documentation

- [English overview](OVERVIEW.md)
- [한국어 설명](OVERVIEW.ko.md)

## Local development

```sh
npm install && npm run check
```

## License

[MIT](LICENSE)
