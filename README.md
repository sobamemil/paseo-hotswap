<p align="center">
  <img src="assets/icon.png" alt="HotSwap icon" width="72" />
</p>

# HotSwap

HotSwap automatically switches your Paseo chat to the next backup model when the current one hits a limit or goes offline.

In HotSwap v0.3.0, order models in a group such as **Flagship**. HotSwap checks that order when a chat, profile, or schedule uses a model in the group. Routing decisions use rules and do not require a model call.

## Screenshots

![HotSwap status dashboard](assets/screenshot-status-en.png)
*Live group status, retry countdowns (`Retry in ...`) vs manual pauses, and quick Pause model or Resume controls.*

![HotSwap tier settings](assets/screenshot-settings-en.png)
*Auto-detected model groups, ordered backup models first, and collapsible Group options.*

## What it does

- **Automatic return after a quota reset**. By default, HotSwap rechecks higher-priority models for chats it previously switched. Once the current turn ends, it opens a continuation on the best available model and waits for your next message. You can disable **Return to higher-priority models** in settings.
- **Active model pill**. The composer shows the active model by default, even before a switch. A rotating ring shows when the model is running. Labels use up to 17 characters. Hover for the full provider and model or open the popover to see the route and cooldown details. Switch and cooldown notices remain visible if you hide the normal pill.
- **Timeline divider**. A single line shows the group, event, and route. It can wrap on narrow screens. A reason appears below when available.
- **Skip unavailable models before starting**. Checks paused models, Paseo usage data, and optional local server health checks so new runs start on a healthy model.
- **Continue interrupted chats in the same workspace**. Waits on the affected model after quota, rate, monthly limit, or overload errors and opens a continuation chat on the next model.
- **Chain multiple backups**. If backup #2 also hits a limit mid-turn, HotSwap steps forward (`1 -> 2 -> 3`) up to your configured limit (default 3, max 5) without looping back.
- **Live dashboard, pause/resume, and dry-run test**. Inspect group health with collapsible model lists, clearly distinguish automatic waits (`Retry in ...`) from manual pauses, use **Pause model** or **Resume** in one tap, and test routing without spending quota.
- **Quota by window**. Model rows can show `5h 48% · wk 79%`. Exhausted windows stand out with their reset times. Offline or unavailable status takes priority over cached quota.
- **Setting tips**. Tap or click the ⓘ beside a setting to show a short explanation. Tips stay collapsed on mobile and desktop until opened.
- **Results back to the parent**. After a subagent is handed off, HotSwap queues its terminal result for the parent without interrupting the parent's turn. It keeps the original subagent ID across switches, follows the parent's own handoff, attempts delivery once, masks common secrets, and caps the text at 8 KB without splitting a UTF-8 character.

## Install

Requires Paseo 0.20.3 or later with at least one configured provider.

```sh
paseo plugin add git:sobamemil/paseo-hotswap
```

## Quick start

1. In **Settings → HotSwap**, group models **By tier** (`Flagship / Fast / Local`) or **By role** (`Orchestrator / Worker / Reviewer / Local`), or create a group manually. Check the suggestions, especially local models behind custom providers. HotSwap recognizes common OpenCode cloud routes even when they serve open-weight models.
2. Order your backup models from top to bottom, expand **Group options** if you need a fallback group or **Local only**, and save.
3. Open **HotSwap** in the sidebar to check live status, use **Pause model** or **Resume** on any model, or test routes in the **Test** tab.

## Good to know

- **Continuation opens a new chat**. Handoff starts a new chat in the same workspace with the original title, system prompt, and up to 16 KB of redacted recent context inline. Longer chats write a `0600` overflow Markdown file (up to 100 KB) that is pruned after 48 hours.
- **Permission matching**. HotSwap uses the provider’s mode catalog to keep read-only chats read-only. Automatic mode selection skips candidates that would require broader permissions or unattended execution. Review explicit mode overrides for writable chats.
- **Subagents and background agents**. Pre-flight switching runs automatically for all agents, while mid-turn handoff for subagents and background agents stays off by default (you can enable either in **Settings → HotSwap**).
- **Local-only group boundary**. Turning on **Local only** blocks fallback to other groups. HotSwap does not check where each model runs, so put only local models in a **Local only** group.
- **Loopback-only local health checks**. Optional health check URLs only allow loopback HTTP addresses (`http://127.0.0.1`, `http://localhost`, `http://[::1]`), such as `http://127.0.0.1:11434/api/tags` for Ollama or `http://127.0.0.1:8080/v1/models` for llama.cpp.
- **Privacy and billing**. Mid-turn handoff sends redacted recent context and the original system prompt to the replacement provider under normal provider billing. Common keys, tokens, and URIs are masked, but redaction cannot guarantee removing every secret.
- **Automatic return**. Enabled by default, `autoFailbackEnabled` can also write `0600` context files under `$PASEO_HOME/plugin-data/hotswap/handoffs` and send redacted recent context and the original system prompt to the recovered higher-priority provider. Files are pruned after 48 hours. To keep context on the original provider, disable both mid-turn handoff and automatic return in **Settings → HotSwap**.

## More documentation

- [English overview](OVERVIEW.md)
- [한국어 설명](OVERVIEW.ko.md)

## Local development

```sh
npm install && npm run check
```

## License

[MIT](LICENSE)
