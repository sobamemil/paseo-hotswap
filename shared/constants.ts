export const PLUGIN_ID = "hotswap";
export const PLUGIN_NAME = "HotSwap";
export const METADATA_NS = "hotswap.";
export const TIMELINE_NOTICE_KIND = "routing-notice";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Strictly allow only loopback HTTP URLs (no credentials, no remote hosts) for local health checks. */
export function isLoopbackHttpUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}
