import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { createHealthProber } from "./health-probe";
import { suggestStarterTiers } from "./tier-suggester";

const providers: object = { snapshot: async () => ({ entries: [] }) };
const paseo = { providers } as PaseoApi;

async function fixture(t: TestContext) {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    paths.push(path);
    if (path === "/timeout") return;
    if (path === "/redirect") response.writeHead(302, { Location: "/not-followed" });
    else if (path === "/rate-limited") response.writeHead(429);
    else if (path === "/unavailable") response.writeHead(503);
    else response.writeHead(path === "/error" ? 500 : 200);
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return { origin: "http://127.0.0.1:" + address.port, paths, prober: createHealthProber() };
}

test("loopback probes coalesce by URL, refresh on demand and never follow redirects", async t => {
  const { origin, paths, prober } = await fixture(t);
  const check = (path: string, model = "m", forceRefresh = false) =>
    prober.check(paseo, "provider", model, { healthCheckUrl: origin + path, forceRefresh });
  const [a, b] = await Promise.all([check("/ok"), check("/ok", "second")]);
  assert(a.healthy && b.healthy);
  assert((await check("/ok")).healthy);
  assert((await check("/ok", "m", true)).healthy);
  assert((await check("/redirect")).healthy);
  assert.deepEqual(paths, ["/ok", "/ok", "/redirect"]);
  prober.invalidate();
  await check("/ok");
  assert.equal(paths.length, 4);
});

test("disabled, missing and invalid probes make no requests", async t => {
  const { paths, origin, prober } = await fixture(t);
  for (const healthCheckUrl of [undefined, "invalid", origin.replace("http://", "http://demo:fake@")]) {
    assert((await prober.check(paseo, "example", "m", { healthCheckUrl })).healthy);
  }
  assert((await prober.check(paseo, "example", "m", { useLocalProbes: false, healthCheckUrl: origin })).healthy);
  assert.deepEqual(paths, []);
});

test("HTTP 500 and timeout report an offline probe", { timeout: 3000 }, async t => {
  const { origin, prober } = await fixture(t);
  for (const path of ["/error", "/timeout"]) {
    assert.deepEqual(await prober.check(paseo, "provider", "m", { healthCheckUrl: origin + path }), {
      healthy: false, status: "probe_offline", detail: "Local health check unreachable",
    });
  }
  assert.deepEqual(await prober.check(paseo, "provider", "m", { healthCheckUrl: origin + "/rate-limited" }), {
    healthy: false, status: "usage_exhausted", detail: "Local health check rate limited (429)",
  });
  assert.deepEqual(await prober.check(paseo, "provider", "m", { healthCheckUrl: origin + "/unavailable" }), {
    healthy: false, status: "provider_unavailable", detail: "Local health check unavailable (503)",
  });
});

test("errored providers fail health checks and never enter suggested tiers", async () => {
  const snapshots: object = { snapshot: async () => ({ entries: [
    { provider: "offline", status: "error", models: [{ id: "large" }] },
    { provider: "disabled", status: "available", enabled: false, models: [{ id: "small" }] },
  ] }) };
  const api = { providers: snapshots } as PaseoApi;
  const prober = createHealthProber();
  const catalog = await prober.getCatalogProviders(api);
  assert.deepEqual(catalog.map(p => p.status), ["unavailable", "unavailable"]);
  assert.equal((await prober.check(api, "offline", "large")).healthy, false);
  assert.equal(suggestStarterTiers(catalog).detectedModels, 0);
});
