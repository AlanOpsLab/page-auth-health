import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

import { classifyReason, isFatal, parseLine, parseHoldUntil, scanLog, pluginProvider } from "../lib/logparse.mjs";
import { statusOf, buildReport } from "../lib/report.mjs";
import { startServer } from "../lib/server.mjs";

// ---- logparse ----------------------------------------------------------------

test("classifyReason and isFatal", () => {
  assert.equal(classifyReason("getaddrinfo ENOTFOUND oidc.us-east-1.amazonaws.com"), "network");
  assert.equal(classifyReason("ECONNRESET: The socket connection was closed unexpectedly"), "network");
  assert.equal(classifyReason("The operation timed out."), "network");
  assert.equal(classifyReason("Kiro's sign-in has expired; sign in again"), "vendor");
  assert.equal(classifyReason("Grok is not signed in for this account any more"), "vendor");
  assert.equal(classifyReason("quota exhausted"), "other");
  assert.equal(isFatal("refreshing Kiro's sign-in: The operation timed out."), false);
  assert.equal(isFatal("Kiro's sign-in has expired; refused by the vendor, the account is marked to sign in again"), true);
});

test("parseLine: renewal failure (network) with provider in parens", () => {
  const line =
    "2026/12/27 09:00:01 plugin [warn]: @magpie-community/opencode-kiro-auth@latest: auth.refresh (kiro): refreshing Kiro's sign-in: The operation timed out.; not renewed this time, the sign-in is kept and renewed on a later try";
  const ev = parseLine(line);
  assert.ok(ev);
  assert.equal(ev.kind, "refresh");
  assert.equal(ev.provider, "kiro");
  assert.equal(ev.class, "network");
  assert.equal(ev.fatal, false);
  assert.equal(ev.msg, "The operation timed out.");
  assert.equal(ev.at, new Date(2026, 11, 27, 9, 0, 1).getTime());
});

test("parseLine: vendor refusal is fatal", () => {
  const line =
    "2026/12/22 08:00:00 plugin [error]: @magpie-community/opencode-kiro-auth@latest: auth.refresh (kiro): Kiro's sign-in has expired; sign in again with `kiro-cli login` or the Kiro IDE; refused by the vendor, the account is marked to sign in again";
  const ev = parseLine(line);
  assert.equal(ev.fatal, true);
  assert.equal(ev.class, "vendor");
});

test("parseLine: old-format signout without parens falls back to package name", () => {
  const line =
    "2026/12/06 10:00:00 plugin [error]: @magpie-community/opencode-grok-auth@latest: auth.refresh: Grok is not signed in for this account any more; add the account in magpie again";
  const ev = parseLine(line);
  assert.ok(ev);
  assert.equal(ev.provider, "");
  assert.equal(ev.pkgProvider, "grok");
  assert.equal(ev.fatal, true);
  assert.equal(pluginProvider(line), "grok");
});

test("parseHoldUntil: month-day form and same-day form, both UTC+8", () => {
  const at = new Date(2026, 11, 20, 23, 0, 0).getTime();
  const crossDay = parseHoldUntil("Dec 21 00:01 UTC+8", at);
  assert.equal(crossDay, Date.UTC(2026, 11, 21, 0, 1) - 8 * 3600_000);
  const sameDay = parseHoldUntil("22:11 UTC+8", at);
  assert.equal(sameDay, Date.UTC(2026, 11, 20, 22, 11) - 8 * 3600_000);
  assert.equal(parseHoldUntil("garbage", at), null);
});

test("parseLine: gateway failure with model hold", () => {
  const line =
    "2026/12/20 23:59:00 gateway: claude's call to kiro/claude-haiku-5.5 on kiro failed: 404 after 2ms: Kiro: Invalid model ID: claude-haiku-5.5 (INVALID_MODEL_ID) (model not served: not asked again before 22:11 UTC+8)";
  const ev = parseLine(line);
  assert.ok(ev);
  assert.equal(ev.kind, "call");
  assert.equal(ev.client, "claude");
  assert.equal(ev.provider, "kiro");
  assert.equal(ev.model, "claude-haiku-5.5");
  assert.equal(ev.code, 404);
  assert.equal(ev.hold, Date.UTC(2026, 11, 20, 22, 11) - 8 * 3600_000);
});

test("scanLog keeps only the window", () => {
  const now = new Date(2026, 11, 28, 12, 0, 0).getTime();
  const text = [
    "2026/12/20 09:00:00 plugin [warn]: @magpie-community/opencode-kiro-auth@latest: auth.refresh (kiro): refreshing Kiro's sign-in: The operation timed out.; not renewed",
    "2026/12/28 11:00:00 plugin [warn]: @magpie-community/opencode-kiro-auth@latest: auth.refresh (kiro): refreshing Kiro's sign-in: getaddrinfo ENOTFOUND x; not renewed",
    "unparsed noise",
  ].join("\n");
  const ev = scanLog(text, { now, windowDays: 7 });
  assert.equal(ev.refresh.length, 1);
  assert.equal(ev.refresh[0].class, "network");
});

// ---- report ------------------------------------------------------------------

// 夹具以测试的固定时刻为基准，不用真实 Date.now()。
function authFixture(now) {
  return {
    kiro: { type: "oauth", expires: 0, accountId: "a@example.com" },
    "kiro#deadbeef": { type: "oauth", expires: now + 3 * 3600_000, accountId: "b@example.com" }, // 临期
    "minimax-code": { type: "oauth", expires: now - 3600_000, name: "MM" }, // 已过期
    "trae-cn": { type: "oauth", expires: now + 10 * 86_400_000, accountId: "Alan" }, // ok
    "ai-studio": { type: "api", key: "x" }, // api
  };
}

test("statusOf covers all five statuses", () => {
  const now = Date.now();
  assert.equal(statusOf({ type: "oauth", expires: 0 }, now).status, "unknown");
  assert.equal(statusOf({ type: "oauth", expires: now - 1 }, now).status, "expired");
  assert.equal(statusOf({ type: "oauth", expires: now + 3600_000 }, now).status, "expiring");
  assert.equal(statusOf({ type: "oauth", expires: now + 10 * 86_400_000 }, now).status, "ok");
  assert.equal(statusOf({ type: "api" }, now).status, "api");
});

test("buildReport: attribution, shared records, holds, totals", () => {
  const now = new Date(2026, 11, 28, 12, 0, 0).getTime();
  const AUTH = authFixture(now);
  const events = {
    refresh: [
      // 无后缀：挂到 kiro 的两个账号，标 shared
      { kind: "refresh", at: now - 3600_000, provider: "kiro", pkgProvider: "", msg: "The operation timed out.", class: "network", fatal: false },
      // 有后缀：只挂一个
      { kind: "refresh", at: now - 7200_000, provider: "kiro#deadbeef", pkgProvider: "", msg: "getaddrinfo ENOTFOUND x", class: "network", fatal: false },
      // 厂商拒绝
      { kind: "refresh", at: now - 600_000, provider: "minimax-code", pkgProvider: "", msg: "MiniMax's sign-in has expired; refused by the vendor", class: "vendor", fatal: true },
    ],
    signout: [],
    calls: [
      { kind: "call", at: now - 60_000, client: "claude", provider: "trae-cn", model: "m1", code: 429, msg: "x", hold: now + 120_000 },
      { kind: "call", at: now - 30_000, client: "claude", provider: "trae-cn", model: "m1", code: 429, msg: "x", hold: now + 180_000 },
      { kind: "call", at: now - 90_000, client: "codex", provider: "grok", model: "m2", code: 502, msg: "x", hold: now - 60_000 }, // 已解开，不算
    ],
  };

  const rep = buildReport(AUTH, events, { now, windowDays: 7 });

  const kiro = rep.accounts.find((a) => a.id === "kiro");
  const kiro2 = rep.accounts.find((a) => a.id === "kiro#deadbeef");
  assert.ok(kiro.shared && kiro2.shared);
  assert.equal(kiro.failures7d, 1); // 只有共享那条
  assert.equal(kiro2.failures7d, 2); // 共享 + 带后缀那条

  const mm = rep.accounts.find((a) => a.id === "minimax-code");
  assert.equal(mm.vendor7d, 1);
  assert.equal(mm.lastFailure.fatal, true);
  assert.equal(mm.status, "expired");

  // 排序：expired 最前
  assert.equal(rep.accounts[0].id, "minimax-code");

  assert.equal(rep.holds.length, 1);
  assert.equal(rep.holds[0].provider, "trae-cn");
  assert.equal(rep.holds[0].count, 2);
  assert.equal(rep.holds[0].until, now + 180_000); // 取最新

  assert.deepEqual(
    { ...rep.totals },
    { accounts: 5, expired: 1, expiring: 1, unknown: 1, api: 1, failures7d: 4, network7d: 3, vendor7d: 1, activeHolds: 1 },
  );
});

// ---- server ------------------------------------------------------------------

function navigateGet(url) {
  // undici 会剥掉 Sec-Fetch-*（浏览器禁改头），要拿注入口令的页面必须发真实导航头。
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { headers: { "sec-fetch-mode": "navigate", accept: "text/html" } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("server: ping, key guard, key injection on navigate, report shape", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-auth-health-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const logFile = join(dir, "app.log");
  const now = new Date();
  const ts = (d) =>
    `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ` +
    `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
  writeFileSync(
    logFile,
    [
      `${ts(now)} plugin [warn]: @magpie-community/opencode-kiro-auth@latest: auth.refresh (kiro): refreshing Kiro's sign-in: The operation timed out.; not renewed this time, the sign-in is kept and renewed on a later try`,
      `${ts(now)} gateway: claude's call to trae-cn/m1 on trae-cn failed: 429 after 3ms: limited (model not served: not asked again before 23:59 UTC+8)`,
      "",
    ].join("\n"),
  );

  const cfg = join(dir, "config");
  mkdirSync(cfg);
  writeFileSync(cfg + "/plugins.json", "{}");
  writeFileSync(
    cfg + "/plugin-auth.json",
    JSON.stringify({
      kiro: { type: "oauth", expires: Date.now() + 5 * 86_400_000, accountId: "a@example.com" },
      "trae-cn": { type: "oauth", expires: Date.now() - 60_000, accountId: "Alan" },
      "ai-studio": { type: "api", key: "x" },
    }),
  );

  const info = await startServer({ port: 0, configDir: cfg, logPath: logFile });
  t.after(() => info?.close?.());
  const base = `http://127.0.0.1:${info.port}`;

  const ping = await (await fetch(`${base}/api/ping`)).json();
  assert.equal(ping.service, "magpie-auth-health");
  assert.equal(ping.ok, true);

  const denied = await fetch(`${base}/api/report`);
  assert.equal(denied.status, 401);

  const page = await navigateGet(`${base}/`);
  assert.equal(page.status, 200);
  const key = /<meta name="magpie-auth-health-key" content="([^"]+)"/.exec(page.body)?.[1];
  assert.ok(key && key.length > 20);

  const rep = await (await fetch(`${base}/api/report`, { headers: { "x-magpie-auth-health-key": key } })).json();
  assert.equal(rep.ok, true);
  assert.equal(rep.authFileMissing, false);
  assert.equal(rep.logFound, true);
  assert.equal(rep.report.totals.accounts, 3);
  assert.equal(rep.report.totals.failures7d, 1); // kiro 的续期失败
  const trae = rep.report.accounts.find((a) => a.id === "trae-cn");
  assert.equal(trae.status, "expired");
  assert.equal(rep.report.holds.length, 1);
  assert.equal(rep.report.holds[0].provider, "trae-cn");
  // 报告里绝不能出现 token 字段
  assert.equal(JSON.stringify(rep.report).includes("refresh\":\""), false);
});
