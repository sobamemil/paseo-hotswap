# HotSwap

HotSwap helps Paseo continue a task when a provider hits a limit or goes offline. It checks model availability before the first request and can hand an interrupted turn to another model in the same workspace. Routing follows your rules and does not call a separate language model.

## What you can configure

- Group comparable models into ordered tiers and choose a fallback tier.
- Skip routes already on cooldown before starting an agent.
- Continue an interrupted turn on an available model without increasing permissions.
- Prevent routing outside the current tier, even when every candidate is unavailable.
- Detect configured providers in one click and preview choices in the dry-run simulator.
- Use the settings interface in English or Korean.

## Installation

Use Paseo 0.20.3 or later with at least one configured provider.

```sh
paseo plugin add git:sobamemil/paseo-hotswap
```

## Quick start

1. Open **Settings → HotSwap** and select **Auto-detect from my providers**.
2. Review the proposed tiers. Put your preferred model first and add at least one alternative for failover.
3. Choose a fallback tier only if it is safe to share the task with those providers. Enabling **Local only** locks routing to the current tier and disables fallback to another tier. Place only local models in that tier. HotSwap does not check where the models run. You can add loopback HTTP health checks for local servers.
4. Use the dry-run simulator to check which model would receive a task if your preferred model were unavailable.
5. Enable mid-turn handoff if you want another agent to continue after a provider limit interrupts a turn.

A continuation inlines up to 16 KB of redacted recent conversation context directly in the prompt alongside the original system prompt, and writes an optional `0600` overflow transcript (pruned after 48 hours) only when history is longer. Redaction is not exhaustive, and provider charges may apply. For details, see the [English overview](OVERVIEW.md) or [한국어 안내](OVERVIEW.ko.md).

## Local development

From a checkout with Node.js and npm available, install the development dependencies and run the type checker and tests:

```sh
npm install
npm run check
```

## License

[MIT](LICENSE)
