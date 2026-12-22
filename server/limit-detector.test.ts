import assert from "node:assert/strict";
import test from "node:test";
import { RouterSettingsSchema } from "../shared/settings";
import { computeCooldownExpiry, detectLimitFailure, parseResetTimestamp } from "./limit-detector";

const observedAt = new Date("2026-10-08T02:00:00.000Z");
function failed(message: string, code?: string, includeOverload?: boolean) {
  return detectLimitFailure({ outcome: { kind: "failed", error: { code, message } },
    turnItems: [], observedAt, includeOverload });
}
function completed(...turnItems: unknown[]) {
  return detectLimitFailure({ outcome: { kind: "completed" }, turnItems, observedAt });
}

for (const [message, code, reason] of [
  ["You reached your monthly Google AI Ultra allowance", "429", "monthly_allowance"],
  ["Your weekly usage limit has been reached", undefined, "weekly_limit"],
  ["You’ve hit your 5-hour limit", undefined, "quota_exhausted"],
  ["5h usage limit reached", undefined, "quota_exhausted"],
  ["Insufficient funds", "payment_required", "spend_cap"],
  ["Budget reached", undefined, "spend_cap"],
  ["Out of usage credits", undefined, "spend_cap"],
  ["Provider denied", "insufficient_quota", "spend_cap"],
  ["Google API response", "RESOURCE_EXHAUSTED", "quota_exhausted"],
  ["Quota has been exceeded", undefined, "quota_exhausted"],
  ["You exceeded your current quota, please check your plan", undefined, "quota_exhausted"],
  ["Try again in 45s", "usage_limit_reached", "quota_exhausted"],
  ["HTTP 429", undefined, "rate_limit"],
  ["Provider error", "rate_limit_exceeded", "rate_limit"],
  ["Too many requests", undefined, "rate_limit"],
  ["Service unavailable", "503", "provider_overload"],
  ["Overloaded", "529", "provider_overload"],
  ["Connection failed", "ECONNREFUSED", "provider_unreachable"],
  ["Unresponsive ACP process", undefined, "provider_unreachable"],
] as const) {
  test("classifies " + message + " " + (code ?? ""), () => assert.equal(failed(message, code)?.reason, reason));
}

test("overload toggle and cancellation are authoritative", () => {
  assert.equal(failed("Provider at capacity", "529", false), null);
  assert.equal(detectLimitFailure({ outcome: { kind: "canceled", reason: "429" },
    turnItems: [{ type: "error", message: "quota exhausted" }] }), null);
});

test("context and length errors never penalize a healthy provider", () => {
  for (const detail of [
    "context_length_exceeded",
    "context window",
    "prompt is too long",
    "input is too long",
    "maximum context",
    "too many tokens",
    "request inline media budget exceeded: request media exceeds limit 25165824",
    "inline_media_budget_exceeded",
    "token budget exceeded",
    "thinking budget exhausted",
    "payload budget exceeded",
    "time budget exceeded",
  ]) {
    assert.equal(failed(detail, "429"), null, detail);
    assert.equal(completed({ type: "error", message: detail }), null, detail);
  }
});

test("never reads tool payloads, user messages, older prose, long messages or info notifications", () => {
  const text = "rate limit exceeded";
  const tool = { type: "tool_call", get text(): never { throw new Error("tool text read"); }, output: text };
  const assistant = { type: "assistant_message", text };
  assert.equal(completed(tool, assistant), null);
  assert.equal(completed(tool), null);
  assert.equal(completed({ type: "user_message", text }), null);
  assert.equal(completed({ type: "notification", level: "info", message: text }), null);
  assert.equal(completed(assistant, { ...assistant, text: "Done" }), null);
  assert.equal(completed({ ...assistant, text: text.padEnd(501, ".") }), null);
  assert.equal(completed({ ...assistant, text: text.padEnd(500, ".") })?.reason, "rate_limit");
  assert.equal(completed(tool, { type: "notification", level: "warning", message: text })?.reason, "rate_limit");
  assert.equal(completed({ type: "error", message: "ENOTFOUND" })?.reason, "provider_unreachable");
  assert.equal(detectLimitFailure({ outcome: { kind: "failed", error: { message: "failed" } },
    turnItems: [tool, assistant] })?.reason, "rate_limit");
});

test("parses absolute, relative, pipe epoch and wall-clock resets", () => {
  const iso = (message: string) => parseResetTimestamp(message, observedAt)?.toISOString();
  assert.equal(iso("resets at 2026-10-09T10:01:02.000Z"), "2026-10-09T10:01:02.000Z");
  assert.equal(iso("limit|1759300000"), new Date(1759300000000).toISOString());
  assert.equal(iso("try again in 2 hours 15 minutes"), "2026-10-08T04:15:00.000Z");
  assert.equal(iso("Please retry in 19h51m49.422874859s."), new Date(observedAt.getTime() + (19 * 3600 + 51 * 60 + 49.422874859) * 1000).toISOString());
  assert.equal(iso("retry in 500ms"), undefined);
  assert.equal(iso("after 30m"), "2026-10-08T02:30:00.000Z");
  assert.equal(iso("in 45s"), "2026-10-08T02:00:45.000Z");
  assert.equal(iso("resets 3pm (Asia/Seoul)"), "2026-10-08T06:00:00.000Z");
  assert.equal(iso("resets 3am (Asia/Seoul)"), "2026-10-08T18:00:00.000Z");
  assert.equal(iso("try again at Oct 9th, 2026 4:13 AM"), new Date(2026, 9, 9, 4, 13).toISOString());
  assert.equal(iso("resets 3pm (Invalid/TZ)"), undefined);
  assert.equal(iso("no time specified"), undefined);
});

test("future reset beats TTL; expired resets and transient errors use category settings", () => {
  const settings = RouterSettingsSchema.parse({});
  const expiry = (s: string) => computeCooldownExpiry(failed(s)!, settings, observedAt).toISOString();
  assert.equal(expiry("quota exceeded in 30m"), "2026-10-08T02:30:00.000Z");
  assert.equal(expiry("monthly limit"), "2026-10-09T02:00:00.000Z");
  assert.equal(expiry("429 |1759300000"), "2026-10-08T02:15:00.000Z");
  assert.equal(expiry("503"), "2026-10-08T02:05:00.000Z");
});

test("completed replies must be standalone error notices, not explanations or code", () => {
  const reply = (text: string) => ({ type: "assistant_message", text });
  for (const text of ["Here is what HTTP 429 means.", "HTTP 429 means too many requests.",
    "Rate limit is a server policy.", "I fixed the quota exceeded error.", "Error: see ```HTTP 429```"]) {
    assert.equal(completed(reply(text)), null, text);
  }
  for (const text of ["Error: HTTP 429", "  Rate limit exceeded.  ", "[System Error] Too many requests",
    "You’ve hit your 5-hour limit", "Monthly quota reached", "Budget exceeded", "Overloaded"]) {
    assert(completed(reply(text)), text);
  }
  assert.equal(completed(reply("429 files processed, 402 skipped.")), null);
  assert.equal(completed(reply("429 Too many requests")), null);
  assert.equal(completed({ type: "tool_call" }, reply("HTTP 429")), null);
  assert.equal(completed({ type: "error", message: "server reported 429" }, reply("Done"))?.reason, "rate_limit");
  assert.equal(detectLimitFailure({ outcome: { kind: "failed", error: { message: "failed" } },
    turnItems: [reply("diagnostic ".repeat(100) + "```HTTP 429```")] })?.reason, "rate_limit");
});

for (const prefix of ["agent executor error: generating and executing", "failed to construct executor"]) {
  const message = prefix + ": unknown model key MODEL_PLACEHOLDER_M535: model not found";
  test("catalog failure in outcome: " + prefix, () => {
    assert.equal(failed(message)?.reason, "provider_unreachable");
  });
  test("catalog failure in system notice: " + prefix, () => {
    assert.equal(completed({ type: "assistant_message", text: "[System Error] " + message })?.reason,
      "provider_unreachable");
  });
}

for (const message of ["HTTP 402 usage balance exhausted", "402: billing denied", "balance exhausted", "usage balance exhausted"]) {
  test("spend cap: " + message, () => {
    assert.equal(failed(message)?.reason, "spend_cap");
    const text = message.startsWith("402:") ? "Error: 402: balance exhausted"
      : message.startsWith("HTTP") ? "[System Error] " + message : message;
    assert.equal(completed({ type: "assistant_message", text })?.reason, "spend_cap");
  });
}

test("ignore longer numbers and discussion of model errors after tools", () => {
  for (const message of ["request 1402", "HTTP 4020", "id A402B"]) assert.equal(failed(message), null);
  assert.equal(completed({ type: "tool_call" },
    { type: "assistant_message", text: "The model not found error can occur during catalog reloads." }), null);
});

for (const message of ["at line 402", "port 402", "402 files processed", "402"]) {
  test("ignore non-status number in " + message, () => {
    assert.equal(failed(message), null);
    assert.equal(completed({ type: "assistant_message", text: message }), null);
  });
}

test("402 needs status context or a billing stop notice", () => {
  for (const text of ["HTTP 402", "HTTP/2 402", "402 Payment Required", "status 402", "status: 402", "code 402",
    "payment failed (402)", "Error: 402: denied", "402 usage depleted", "402 balance low"]) {
    assert.equal(failed(text)?.reason, "spend_cap", text);
  }
  assert.equal(failed("denied", "402")?.reason, "spend_cap");
  assert.equal(completed({ type: "error", message: "HTTP/2 402" })?.reason, "spend_cap");
  assert.equal(completed({ type: "error", message: "Error: 402 usage depleted" })?.reason, "spend_cap");
});

for (const text of ["Failed to compile src/index.ts(402): unexpected token", "request failed (402)"]) {
  test("reject ambiguous parenthesized number: " + text, () => assert.equal(failed(text), null));
}

for (const text of ["HTTP 402 can occur when billing is disabled.", "402 files processed, 429 skipped.",
  "HTTP 429 can occur when throttled.", "HTTP 429 files skipped.", "402: denied"]) {
  test("ignore explanatory or ambiguous closing text: " + text, () => {
    assert.equal(completed({ type: "assistant_message", text }), null);
  });
}

for (const [text, reason, postToolAllowed] of [
  ["[System Error] HTTP/2 402 balance exhausted", "spend_cap", true],
  ["Error: 402: payment required", "spend_cap", false],
  ["unknown model key MODEL_PLACEHOLDER_M535: model not found", "provider_unreachable", false],
] as const) {
  test("recognize standalone notice: " + text, () => {
    const reply = { type: "assistant_message", text };
    assert.equal(completed(reply)?.reason, reason);
    assert.equal(completed({ type: "tool_call" }, reply)?.reason ?? null, postToolAllowed ? reason : null);
    assert.equal(failed(text)?.reason, reason);
  });
}

for (const text of ["402 payment records processed successfully.", "HTTP 402 usually means the subscription has expired.",
  "HTTP 429", "HTTP/2 402", "HTTP 402 usage balance exhausted", "402: billing denied", "402 usage depleted"]) {
  test("completed status text needs an explicit error prefix: " + text, () => {
    assert.equal(completed({ type: "assistant_message", text }), null);
  });
}

for (const message of ["HTTP status:402", "status:402", "code:402"]) {
  test("compact payment status in failure signals: " + message, () => {
    assert.equal(failed(message)?.reason, "spend_cap");
    assert.equal(completed({ type: "error", message })?.reason, "spend_cap");
    assert.equal(completed({ type: "notification", level: "warning", message })?.reason, "spend_cap");
  });
}

for (const message of ["src/status:402:17: unexpected token", "src/code:402:3", "src/status:402",
  "status:402:17", "code:402:3", "src\\code:402"]) {
  test("ignore file coordinates in " + message, () => assert.equal(failed(message), null));
}

test("catalog key matching is bounded to 200 characters", () => {
  const message = (length: number) => "unknown model key " + "a".repeat(length) + ": model not found";
  assert.equal(failed(message(200))?.reason, "provider_unreachable");
  assert.equal(failed(message(201)), null);
});

test("every error signal is bounded to 4096 head+tail Unicode code points", () => {
  const middle = "😀".repeat(2048) + " HTTP 402 " + "😀".repeat(2048);
  assert.equal(failed(middle), null);
  assert.equal(failed("failure", middle), null);
  assert.equal(completed({ type: "error", code: middle }), null);
  assert.equal(completed({ type: "notification", level: "warning", text: middle }), null);
  assert.equal(detectLimitFailure({ outcome: { kind: "failed", error: { message: "failure" } },
    turnItems: [{ type: "assistant_message", text: middle }] }), null);
  assert.equal(failed("😀".repeat(4096) + " HTTP 402")?.reason, "spend_cap");
  assert.equal(failed("😀".repeat(4087) + " HTTP 402")?.reason, "spend_cap");
});

test("a 1 MiB catalog diagnostic is processed in under 100 ms", () => {
  const text = "unknown model key ".repeat(60000).slice(0, 1024 * 1024);
  const start = performance.now();
  const result = failed(text);
  const elapsed = performance.now() - start;
  assert.equal(result, null);
  assert(elapsed < 100, "detector took " + elapsed.toFixed(2) + " ms");
});

for (const text of ["Error: 402: anything", "Error: the status code 402 is returned", "[System Error] HTTP/2 402",
  "Error: 402 usage depleted", "Error: 402: denied", "[System Error] 402: billing denied"]) {
  test("payment status is only trusted in error signals: " + text, () => {
    const reply = { type: "assistant_message", text };
    assert.equal(completed(reply), null);
    assert.equal(completed({ type: "error", message: "other failure" }, reply), null);
    assert.equal(failed(text)?.reason, "spend_cap");
    assert.equal(completed({ type: "error", message: text })?.reason, "spend_cap");
    assert.equal(detectLimitFailure({ outcome: { kind: "failed", error: { message: "failed" } },
      turnItems: [reply] })?.reason, "spend_cap");
  });
}

for (const [message, reason] of [
  ["Usage balance\nexhausted", "spend_cap"],
  ["Quota\nexceeded", "quota_exhausted"],
  ["unknown model key MODEL_PLACEHOLDER_M535:\nmodel not found", "provider_unreachable"],
] as const) {
  test("normalize wrapped failure phrase for " + reason, () => {
    assert.equal(failed(message)?.reason, reason);
    assert.equal(completed({ type: "error", message })?.reason, reason);
    assert.equal(completed({ type: "assistant_message", text: message })?.reason, reason);
  });
}

for (const point of ["a", "😀"]) {
  test("signal cap does not manufacture HTTP 402 from HTTP 4020 after " + point, () => {
    const prefix = point.repeat(4087) + " HTTP 402";
    assert.equal(failed(prefix + "0"), null);
    assert.equal(completed({ type: "error", message: prefix + "0 denied" }), null);
    assert.equal(failed(prefix + " denied")?.reason, "spend_cap");
    assert.equal(failed(prefix)?.reason, "spend_cap");
  });
}

test("separate failure and warning signals cannot form a monthly allowance phrase", () => {
  const detect = (message: string, warning: string) => detectLimitFailure({
    outcome: { kind: "failed", error: { message } },
    turnItems: [{ type: "notification", level: "warning", message: warning }],
    observedAt,
  });
  assert.equal(detect("Failed to export monthly report", "Query result limit is 1000 rows."), null);
  assert.equal(detect("HTTP 429", "Monthly quota exceeded")?.reason, "monthly_allowance");
});

test("check the original length before accepting a closing stop notice", () => {
  const text = "Error: HTTP 429 in the following example: " + JSON.stringify({ trace: "x".repeat(5000) });
  assert.equal(completed({ type: "assistant_message", text }), null);
});

test("a long JSON trace preserves the preceding rate limit code", () => {
  const text = JSON.stringify({ code: "rate_limit_exceeded", trace: "x".repeat(5000) });
  assert.equal(failed(text)?.reason, "rate_limit");
  assert.equal(completed({ type: "error", message: text })?.reason, "rate_limit");
});

test("a long cut token followed by a delimiter is trimmed in linear time", () => {
  const text = "a".repeat(4095) + "." + "b".repeat(100);
  const started = performance.now();
  for (let index = 0; index < 200; index++) {
    completed({ type: "error", message: text });
  }
  assert.ok(performance.now() - started < 100);
});

test("an unbroken token cut at the limit is not a signal", () => {
  assert.equal(failed("x_".repeat(2040) + "payment_requiredness_" + "y".repeat(50)), null);
});

test("multi-timestamp proxy errors prefer the latest future upstream reset over short proxy retries", () => {
  const at1220 = new Date("2026-12-22T03:20:33.000Z");
  const planLimitProxy =
    "All available accounts for model gemini-4-neon are cooling down, earliest available at 2026-12-22T12:32:49+09:00; " +
    "Plan limit: You've reached your usage limit for this model (resets in 5 hours, 17 minutes).";
  assert.equal(
    parseResetTimestamp(planLimitProxy, at1220)?.toISOString(),
    new Date(at1220.getTime() + (5 * 3600 + 17 * 60) * 1000).toISOString(),
  );

  const at1234 = new Date("2026-12-22T03:34:48.000Z");
  const dailyLimitProxy =
    "All available accounts for model gemini-4-neon are cooling down, earliest available at 2026-12-22T13:32:55+09:00; " +
    "Daily limit: You exceeded your current quota. Please retry in 4h25m12s. Please try again in 3488s.";
  assert.equal(
    parseResetTimestamp(dailyLimitProxy, at1234)?.toISOString(),
    new Date(at1234.getTime() + (4 * 3600 + 25 * 60 + 12) * 1000).toISOString(),
  );

  // Past log timestamp is ignored when a future relative reset exists.
  const loggedError = "[2026-12-22T03:34:47Z] Error 429: Please retry in 2h30m.";
  assert.equal(
    parseResetTimestamp(loggedError, at1234)?.toISOString(),
    new Date(at1234.getTime() + (2 * 3600 + 30 * 60) * 1000).toISOString(),
  );

  // Across multiple signals, detectLimitFailure picks the latest future reset.
  const multiSignal = detectLimitFailure({
    outcome: { kind: "failed", error: { message: "429 earliest available at 2026-12-22T13:32:55+09:00" } },
    turnItems: [{ type: "error", message: "Quota exceeded. Please retry in 4h25m12s." }],
    observedAt: at1234,
  });
  assert.equal(
    multiSignal?.resetAt?.toISOString(),
    new Date(at1234.getTime() + (4 * 3600 + 25 * 60 + 12) * 1000).toISOString(),
  );
});

test("detects multi-account proxy exhaustion phrases, long-body tail signals, per-signal context errors, and prefixed/post-tool stop notices", () => {
  // 1. Multi-account proxy exhaustion phrases.
  for (const msg of [
    "all accounts exhausted",
    "no available accounts",
    "account pool exhausted",
    "All available accounts for model gemini-helium are cooling down",
    "사용 가능 계정이 모두 대기 상태입니다",
  ]) {
    assert.equal(failed(msg)?.reason, "quota_exhausted", msg);
  }

  // 2. Long (> 4096 code points) error body captures trailing RESOURCE_EXHAUSTED and resetAt.
  const longError = "stack line\n".repeat(600) + "status: RESOURCE_EXHAUSTED. Please retry in 4h25m12s.";
  const tailDetected = failed(longError);
  assert.equal(tailDetected?.reason, "quota_exhausted");
  assert.equal(
    tailDetected?.resetAt?.toISOString(),
    new Date(observedAt.getTime() + (4 * 3600 + 25 * 60 + 12) * 1000).toISOString(),
  );
  // Middle buried token outside head (2048) and tail (2048) stays ignored.
  assert.equal(failed("a".repeat(3000) + " HTTP 402 " + "b".repeat(3000)), null);
  // Cut at 2048 head or tail boundary never manufactures HTTP 402.
  assert.equal(failed("a".repeat(2039) + " HTTP 4020" + "b".repeat(3000)), null);
  assert.equal(failed("a".repeat(3000) + " HTTP 1402 " + "b".repeat(2040)), null);

  // 3. contextError in one signal does not suppress a real quota/429 error in another signal.
  const mixedSignals = detectLimitFailure({
    outcome: { kind: "failed", error: { message: "HTTP 429 Quota exceeded" } },
    turnItems: [{ type: "notification", level: "warning", message: "token budget exceeded" }],
    observedAt,
  });
  assert.equal(mixedSignals?.reason, "quota_exhausted");
  // Same-event code 429 + context_length_exceeded still stays ignored.
  assert.equal(failed("context_length_exceeded", "429"), null);

  // 4. Prefixed stopNotice and post-tool provider/system stop notices.
  assert.equal(completed({ type: "assistant_message", text: "[aistudio2api] All accounts exhausted" })?.reason, "quota_exhausted");
  assert.equal(completed({ type: "tool_call" }, { type: "assistant_message", text: "[aistudio2api] All accounts exhausted" })?.reason, "quota_exhausted");
  assert.equal(completed({ type: "tool_call" }, { type: "assistant_message", text: "[System Error] Quota exceeded. Please retry in 2h." })?.reason, "quota_exhausted");
  assert.equal(completed({ type: "tool_call" }, { type: "assistant_message", text: "All available accounts for model gemini-helium are cooling down." })?.reason, "quota_exhausted");
  // Explanatory prose or bare tool error summaries after tool calls still stay ignored.
  assert.equal(completed({ type: "tool_call" }, { type: "assistant_message", text: "[aistudio2api] Rate limit exceeded means too many requests." }), null);
  assert.equal(completed({ type: "tool_call" }, { type: "assistant_message", text: "rate limit exceeded" }), null);
});
