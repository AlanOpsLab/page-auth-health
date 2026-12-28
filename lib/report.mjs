// 纯计算：plugin-auth.json + 日志事件 → 看板报告。
// 绝不把 token（refresh/access/key）放进报告，只留过期时间等元数据。

export function providerName(id) {
  const NAMES = {
    kiro: "Kiro",
    "minimax-code": "MiniMax Code",
    "minimax-code-global": "MiniMax Code (Global)",
    "trae-cn": "Trae CN",
    "trae-global": "Trae Global",
    "doubao-work": "豆包工作",
    qwenwork: "QwenWork",
    zcode: "ZCode",
    grok: "Grok",
    today: "Grok Build (today)",
    "agy-cli": "Antigravity (agy CLI)",
    "ai-studio": "Google AI Studio",
    "opencode-zen-free": "OpenCode Zen Free",
    workbuddy: "WorkBuddy",
    "workbuddy-ai": "WorkBuddy AI",
    qoder: "Qoder",
  };
  const base = String(id || "").split("#")[0];
  return NAMES[base] || base;
}

const EXPIRING_MS = 24 * 3600_000; // 剩不到一天算「即将过期」

// oauth 条目 → {status, expiresInMs}。expires=0 或缺失 = 未知（厂商没给过期时间）。
export function statusOf(entry, now) {
  if (entry?.type !== "oauth") return { status: "api", expiresInMs: null };
  const exp = Number(entry?.expires);
  if (!Number.isFinite(exp) || exp <= 0) return { status: "unknown", expiresInMs: null };
  const diff = exp - now;
  if (diff <= 0) return { status: "expired", expiresInMs: diff };
  return { status: diff < EXPIRING_MS ? "expiring" : "ok", expiresInMs: diff };
}

const SEVERITY = { expired: 0, expiring: 1, unknown: 2, ok: 3, api: 4 };

// auth: plugin-auth.json 的对象；events: scanLog 的返回。
export function buildReport(auth, events, { now = Date.now(), windowDays = 7 } = {}) {
  const accounts = [];
  const byKey = new Map();
  const byProv = new Map();

  for (const [id, entry] of Object.entries(auth || {})) {
    if (!entry || typeof entry !== "object") continue;
    const provider = id.split("#")[0];
    const suffix = id.includes("#") ? id.slice(provider.length + 1) : "";
    const { status, expiresInMs } = statusOf(entry, now);
    const acct = {
      id,
      provider,
      suffix,
      name: String(entry.name || entry.accountId || "").trim(),
      type: entry.type === "oauth" ? "oauth" : String(entry.type || "api"),
      status,
      expiresInMs,
      failures7d: 0,
      network7d: 0,
      vendor7d: 0,
      lastFailure: null,
      shared: false,
    };
    accounts.push(acct);
    byKey.set(id, acct);
    if (!byProv.has(provider)) byProv.set(provider, []);
    byProv.get(provider).push(acct);
  }

  // 续期失败行没有账号后缀时（老格式），挂到该 provider 的所有账号上并标 shared。
  const attach = (ev) => {
    let targets = [];
    if (ev.provider && ev.provider.includes("#")) {
      const t = byKey.get(ev.provider);
      targets = t ? [t] : [];
    } else if (ev.provider) {
      targets = byProv.get(ev.provider) || [];
    } else if (ev.pkgProvider) {
      targets = byProv.get(ev.pkgProvider) || [];
    }
    for (const t of targets) {
      t.failures7d += 1;
      if (ev.class === "vendor") t.vendor7d += 1;
      else if (ev.class === "network") t.network7d += 1;
      if (!t.lastFailure || ev.at > t.lastFailure.at) {
        t.lastFailure = { at: ev.at, msg: String(ev.msg || "").slice(0, 300), class: ev.class, fatal: !!ev.fatal };
      }
    }
    if (targets.length > 1) for (const t of targets) t.shared = true;
  };
  for (const ev of events?.refresh || []) attach(ev);
  for (const ev of events?.signout || []) attach(ev);

  // hold：按 provider|model 聚合，留最新的到期时间和次数；只展示还没解开的。
  const holdMap = new Map();
  for (const call of events?.calls || []) {
    if (!call.hold || call.hold <= 0) continue;
    const key = `${call.provider}|${call.model}`;
    const cur = holdMap.get(key) || { provider: call.provider, model: call.model, count: 0, lastAt: 0, until: 0 };
    cur.count += 1;
    if (call.at > cur.lastAt) cur.lastAt = call.at;
    if (call.hold > cur.until) cur.until = call.hold;
    holdMap.set(key, cur);
  }
  const holds = [...holdMap.values()]
    .filter((h) => h.until > now)
    .sort((a, b) => b.until - a.until);

  accounts.sort(
    (a, b) =>
      SEVERITY[a.status] - SEVERITY[b.status] ||
      b.failures7d - a.failures7d ||
      a.id.localeCompare(b.id),
  );

  const totals = {
    accounts: accounts.length,
    expired: accounts.filter((a) => a.status === "expired").length,
    expiring: accounts.filter((a) => a.status === "expiring").length,
    unknown: accounts.filter((a) => a.status === "unknown").length,
    api: accounts.filter((a) => a.status === "api").length,
    failures7d: accounts.reduce((s, a) => s + a.failures7d, 0),
    network7d: accounts.reduce((s, a) => s + a.network7d, 0),
    vendor7d: accounts.reduce((s, a) => s + a.vendor7d, 0),
    activeHolds: holds.length,
  };

  return { builtAt: now, windowDays, accounts, holds, totals };
}
