import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { RouterSettings } from "../shared/settings";
import type { LimitReason } from "../shared/types";

export interface LimitDetection {
  reason: LimitReason;
  resetAt: Date | null;
  detail: string;
}

const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// Convert a provider's local reset time to an instant without changing process TZ.
function wallClock(match: RegExpMatchArray, observedAt: Date): Date | null {
  const [, month, day, year, hour, minutes, meridiem, zone] = match;
  const h = Number(hour), m = Number(minutes ?? 0);
  if (m > 59 || (meridiem ? h < 1 || h > 12 : h > 23)) return null;
  const hours = meridiem ? h % 12 + (meridiem.toLowerCase() === "pm" ? 12 : 0) : h;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
    });
    const asWall = (instant: Date) => {
      const p = Object.fromEntries(fmt.formatToParts(instant).map(part => [part.type, Number(part.value)]));
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    };
    const today = new Date(asWall(observedAt));
    const local = new Date(Date.UTC(
      year ? Number(year) : today.getUTCFullYear(),
      month ? monthNames.indexOf(month.slice(0, 3).toLowerCase()) : today.getUTCMonth(),
      day ? Number(day) : today.getUTCDate(), hours, m,
    ));
    if (day && local.getUTCDate() !== Number(day)) return null;
    if (!year && local.getTime() <= today.getTime()) {
      if (month) local.setUTCFullYear(local.getUTCFullYear() + 1);
      else local.setUTCDate(local.getUTCDate() + 1);
    }
    let utc = local.getTime();
    for (let i = 0; i < 3; i++) {
      const offset = local.getTime() - asWall(new Date(utc));
      if (offset === 0) return new Date(utc);
      utc += offset;
    }
  } catch { /* Ignore invalid provider time zones. */ }
  return null;
}

export function parseResetTimestamp(text: string, observedAt: Date): Date | null {
  const candidates: Date[] = [];
  const add = (date: Date | null) => {
    if (date && Number.isFinite(date.getTime())) candidates.push(date);
  };
  for (const iso of text.matchAll(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?\b/gi)) {
    const parsed = Date.parse(iso[0]);
    if (Number.isFinite(parsed)) add(new Date(parsed));
  }
  for (const epoch of text.matchAll(/\|\s*(\d{13}|\d{10})\b/g)) {
    add(new Date(Number(epoch[1]) * (epoch[1].length === 10 ? 1000 : 1)));
  }
  for (const relative of text.matchAll(/\b(?:in|after|retry-after:?)\s+((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])(?![a-z])[,\s]*)+)/gi)) {
    let ms = 0;
    for (const part of relative[1].toLowerCase().matchAll(/(\d+(?:\.\d+)?)\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])(?![a-z])/g)) {
      const unit = part[0].slice(part[1].length).trim()[0];
      const factor = { d: 86400, h: 3600, m: 60, s: 1 }[unit];
      if (factor) ms += Number(part[1]) * factor * 1000;
    }
    if (ms > 0) add(new Date(observedAt.getTime() + ms));
  }
  for (const clock of text.matchAll(/\b(?:resets?|try again|available again)(?:\s+at)?\s*:?\s*(?:(Jan\w*|Feb\w*|Mar\w*|Apr\w*|May|Jun\w*|Jul\w*|Aug\w*|Sep\w*|Oct\w*|Nov\w*|Dec\w*)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:\s+at)?\s+)?(\d{1,2})(?::(\d\d))?\s*(am|pm)?\b(?:\s*\(([A-Za-z0-9_+/-]+)\))?/gi)) {
    if (clock[5] || clock[6]) add(wallClock(clock, observedAt));
  }
  if (candidates.length === 0) return null;
  const future = candidates.filter(date => date.getTime() > observedAt.getTime());
  if (future.length > 0) {
    return future.reduce((latest, current) => current.getTime() > latest.getTime() ? current : latest);
  }
  return candidates[0];
}

const MAX_SIGNAL_CODE_POINTS = 4096;

function boundedSignal(text: string) {
  if (text.length <= MAX_SIGNAL_CODE_POINTS) return text;
  // Stop iterating at the limit without allocating a copy of the entire diagnostic.
  let end = 0;
  let count = 0;
  for (const point of text) {
    end += point.length;
    if (++count === MAX_SIGNAL_CODE_POINTS) break;
  }
  if (end === text.length) return text;
  const capped = text.slice(0, end);
  // A whitespace boundary already ends a complete token. Preserve JSON delimiters.
  if (/\s/.test(text[end])) return capped;
  const points = Array.from(capped);
  let keep = points.length;
  while (keep > 0 && /[\p{L}\p{N}_]/u.test(points[keep - 1])) keep--;
  return points.slice(0, keep).join("");
}

const paymentStatus = /(?<![\\/])\b(?:HTTP(?:\/\d+(?:\.\d+)?)?|status|code)(?:\s*:\s*|\s+)\(?402\b(?!:\d)|\bError:\s*402:|\b(?:billing|payment|usage|balance)(?:\s+failed)?\s*\(402\)|(?:\b402|\(402\))(?::\s*|\s+)(?:billing|payment|usage|balance)\b/i;
const contextError = /\b(?:context (?:length|window)|(?:prompt|input) (?:is )?too long|maximum context|too many tokens|(?:(?:inline )?media|token|thinking|context|payload|time|latency|memory) budget (?:reached|exceeded|exhausted)|request media exceeds limit)\b/i;
const patterns: [LimitReason, RegExp][] = [
  ["monthly_allowance", /\b(?:monthly\b.{0,120}\b(?:allowance|quota|limit)|reached your monthly)\b/i],
  ["weekly_limit", /\bweekly (?:usage )?(?:limit|quota)\b/i],
  ["spend_cap", /\b(?:spend(?:ing)? (?:cap|limit)|budget (?:reached|exceeded|exhausted)|out of (?:usage )?credits|credit balance|balance exhausted|insufficient quota|payment required)\b/i],
  ["quota_exhausted", /\b(?:quota (?:has been )?(?:reached|exceeded|exhausted)|exceeded (?:your )?(?:current |daily |monthly )?quota|resource exhausted|usage limit (?:reached|exceeded)|(?:5|five) ?(?:hours?|h) (?:usage )?limit|you(?:['’]?ve| have)? (?:hit|reached) your (?:usage |session |daily |5 hour |five hour )?limit)\b/i],
  ["rate_limit", /\b(?:rate limit(?:ed|ing)?|too many requests|429)\b/i],
  ["provider_overload", /\b(?:overloaded|529|503|service unavailable|temporarily unavailable|(?:at |over )?capacity)\b/i],
  ["provider_unreachable", /\b(?:ECONNREFUSED|ENOTFOUND|ETIMEDOUT|socket hang up|unresponsive acp process|failed to connect|unknown model key [^:]{1,200}: model not found)\b/i],
];

// Without an error event, require an explicit error prefix or a provider notice.
// HTTP labels and status numbers alone never establish that a completed turn failed.
const stopNotice = /^(?:\[System Error\]|Error:|unknown model key [\w.-]{1,200}: model not found|(?:Usage )?balance exhausted|You(?:['’]?ve| have)\s+(?:hit|reached)|(?:Monthly|Weekly|Daily|Session|Usage|Rate)\s+(?:allowance|limit|quota)|Quota\s+(?:exceeded|reached|exhausted)|Too many requests|Service unavailable|Temporarily unavailable|Overloaded|Insufficient quota|Credit balance|Spending cap|Budget\s+(?:reached|exceeded|exhausted))(?=$|[\s.,:!(])/i;

function isStopNotice(text: string) {
  const trimmed = text.trim();
  if (trimmed.length > 500 || trimmed.includes("```")) return false;
  const message = trimmed.replace(/\s+/g, " ");
  const prefix = stopNotice.exec(message)?.[0];
  if (!prefix) return false;
  const rest = message.slice(prefix.length);
  return !/^\s*(?:[:,-]\s*)?(?:(?:errors?|responses?)\s+)?(?:(?:can|may|could|might)\s+|files?\b|means?|is|are|refers? to|indicates?|occurs?|happens?|explained)\b/i.test(rest);
}

function isItem(item: unknown): item is Record<string, unknown> {
  return typeof item === "object" && item !== null;
}

export function detectLimitFailure(params: {
  outcome: PluginTurnOutcome;
  turnItems: readonly unknown[];
  observedAt?: Date;
  includeOverload?: boolean;
}): LimitDetection | null {
  const { outcome, turnItems, observedAt = new Date(), includeOverload = true } = params;
  if (outcome.kind === "canceled") return null;
  const signals: { raw: string; normalized: string; isError: boolean }[] = [];
  function addSignal(text: string, isError = true) {
    const raw = boundedSignal(text);
    signals.push({ raw, normalized: raw.replace(/[_-]+/g, " ").replace(/\s+/g, " "), isError });
  }
  function addCode(code?: string) {
    if (code) addSignal(code === "402" ? "HTTP 402" : code);
  }
  if (outcome.kind === "failed") {
    addCode(outcome.error.code);
    addSignal(outcome.error.message);
  }
  const items = turnItems.filter(isItem);
  for (const item of items) {
    if (item.type !== "error" && !(item.type === "notification" && item.level !== "info")) continue;
    if (typeof item.code === "string") addCode(item.code);
    if (typeof item.message === "string") addSignal(item.message);
    else if (typeof item.text === "string") addSignal(item.text);
  }
  const closing = items.at(-1);
  if (closing?.type === "assistant_message" && typeof closing.text === "string") {
    if (outcome.kind === "failed") addSignal(closing.text);
    else if (!items.some(item => item.type === "tool_call") && isStopNotice(closing.text)) {
      addSignal(closing.text, false);
    }
  }
  if (signals.some(signal => contextError.test(signal.normalized))) return null;
  for (const [reason, pattern] of patterns) {
    if (reason === "provider_overload" && !includeOverload) continue;
    for (const { raw, normalized, isError } of signals) {
      if (!pattern.test(normalized) && !(isError && reason === "spend_cap" && paymentStatus.test(raw))) continue;
      // A provider may put the reason in one signal and the real reset time in another.
      let resetAt: Date | null = null;
      for (const signal of signals) {
        const parsed = parseResetTimestamp(signal.raw, observedAt);
        if (!parsed) continue;
        if (!resetAt) {
          resetAt = parsed;
        } else if (parsed.getTime() > observedAt.getTime() &&
          (resetAt.getTime() <= observedAt.getTime() || parsed.getTime() > resetAt.getTime())) {
          resetAt = parsed;
        }
      }
      return { reason, resetAt, detail: reason.replaceAll("_", " ") };
    }
  }
  return null;
}

export function computeCooldownExpiry(detection: LimitDetection, settings: RouterSettings, observedAt = new Date()): Date {
  if (detection.resetAt && detection.resetAt > observedAt) return detection.resetAt;
  const { reason } = detection;
  const minutes = reason === "provider_overload" || reason === "provider_unreachable"
    ? settings.defaultOverloadCooldownMin
    : reason === "monthly_allowance" || reason === "weekly_limit" || reason === "spend_cap"
      ? settings.defaultMonthlyCooldownHours * 60
      : settings.defaultRateLimitCooldownMin;
  return new Date(observedAt.getTime() + minutes * 60_000);
}
