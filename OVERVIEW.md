HotSwap routes Paseo tasks among the models you group into tiers. It checks availability before a task starts and can continue an interrupted turn on another model. A fixed set of rules chooses the route without asking another language model.

## How it works

Before an agent starts, HotSwap checks saved cooldowns, Paseo usage data and any local health checks you enabled. It looks for an available model in the configured order, including a configured fallback tier only when **Local only** is off. If the check times out or no alternative is available, Paseo receives the original request.

When a provider reports a quota, rate, monthly usage or overload limit during a turn, HotSwap records a cooldown for that route. With mid-turn handoff enabled, it can start a continuation agent in the same workspace. The new agent receives a bounded redacted excerpt of the recent conversation directly in its continuation prompt, keeps the title and original system prompt, and cannot gain a more permissive permission mode.

## Setup

1. Configure your providers in Paseo 0.20.3 or later.
2. Open **Settings → HotSwap**. Select **Auto-detect from my providers** or create your own tiers. Review the model order and any fallback tier.
3. **Local only** locks routing to this tier and prevents fallback to another tier. Put only local models in it. HotSwap does not verify where each model runs.
4. For local servers, optionally add a loopback HTTP health check URL.

## Data access and limits

HotSwap reads the model and mode catalog, Paseo usage data and recent timeline entries. Optional health checks contact only loopback HTTP URLs you configure on `127.0.0.1`, `localhost` or `::1`.

HotSwap stores cooldowns and recent routing history in `$PASEO_HOME/plugin-data/hotswap`. Files use `0600` permissions and directories use `0700`. A mid-turn handoff includes up to 16 KB of redacted recent conversation context inline in the continuation prompt. When conversation history exceeds that inline limit, HotSwap also writes an optional `0600` overflow Markdown transcript (up to 100 KB) and prunes overflow transcripts older than 48 hours. Redaction masks common credential formats, but sensitive information can remain.

The replacement provider receives recent conversation context and the original system prompt. Its usual charges may apply. Disable mid-turn handoff to prevent this transfer. To keep work on your device, check that every model in your local-only tier runs locally.
