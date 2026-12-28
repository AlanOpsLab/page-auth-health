// 纯解析：把 app.log 的行变成结构化事件。不碰文件系统、不依赖时钟以外的时间。
// magpie 日志词汇（2026-12 实测）：
//   续期失败（warn）  plugin [warn]: <pkg>: auth.refresh (<provider>): refreshing X's sign-in: <原因>; not renewed this time, ...
//   厂商拒绝（error） plugin [error]: <pkg>: auth.refresh (<provider>): ...; refused by the vendor, the account is marked to sign in again
//   掉登录（error）   plugin [error]: <pkg>: auth.refresh: X is not signed in for this account any more; ...
//   调用失败+hold    gateway: <client>'s call to <prov>/<model> on <prov> failed: <code> after ...: ... (model not served: not asked again before <time> UTC+8)

const TS = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2}) /;

// 行首时间戳（本地时区）→ epoch ms。
export function lineTime(line) {
  const m = TS.exec(line);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

// "refreshing Kiro's sign-in: <真正原因>" → "<真正原因>"
export function stripRefreshPrefix(msg) {
  return String(msg || "").replace(/^refreshing .*?'s sign-in: /, "");
}

// 原因分类。vendor = 厂商明确拒绝/过期/掉登录，重登才能解决；
// network = 本机网络/代理到厂商端点的连通问题；其余归 other。
export function classifyReason(msg) {
  const m = String(msg || "");
  if (/refused by the vendor|has expired|not signed in|sign in again/i.test(m)) return "vendor";
  if (
    /ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTCONN|getaddrinfo|timed out|socket|fetch failed|network/i.test(
      m,
    )
  )
    return "network";
  return "other";
}

// fatal = 厂商已经拒绝，这张凭证要人工重新登录，靠重试救不回来。
export function isFatal(msg) {
  return /refused by the vendor|has expired|not signed in/i.test(String(msg || ""));
}

// 从插件包名提取 provider：@magpie-community/opencode-kiro-auth@latest → kiro。
// 只在没有 (provider) 括号时用，兼容老格式（如 auth.refresh 后面不带括号的掉登录行）。
export function pluginProvider(line) {
  const m = /(?:@[\w.-]+\/)?(?:opencode-)?([a-z0-9][a-z0-9-]*?)-auth@/.exec(line);
  return m ? m[1] : "";
}

// hold 到期时间：'Dec 21 00:01 UTC+8'（跨天带月份）或 '22:11 UTC+8'（当天）。
// 日志时间戳是本地时间，hold 文案是 UTC+8；按 UTC+8 解释，时区不同的机器误差最多几小时。
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
export function parseHoldUntil(text, lineAt) {
  const t = String(text || "")
    .replace(/\s*UTC[+-]\d{1,2}(?::\d{2})?$/, "")
    .trim();
  let m = /^([A-Z][a-z]{2}) (\d{1,2}) (\d{2}):(\d{2})$/.exec(t);
  if (m && m[1] in MONTHS) {
    const year = new Date(lineAt).getFullYear();
    return Date.UTC(year, MONTHS[m[1]], +m[2], +m[3], +m[4]) - 8 * 3600_000;
  }
  m = /^(\d{2}):(\d{2})$/.exec(t);
  if (m) {
    const d = new Date(lineAt);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), +m[1], +m[2]) - 8 * 3600_000;
  }
  return null;
}

// 一行 → 一个事件，或 null。kind: refresh | signout | call
export function parseLine(line) {
  const at = lineTime(line);
  if (at == null) return null;

  let m = /plugin \[(?:warn|error)\]: \S+: auth\.refresh(?: \(([^)]*)\))?: (.+)$/.exec(line);
  if (m) {
    // 去掉 magpie 自己的固定尾巴，只留真正的原因。
    const msg = stripRefreshPrefix(m[2]).replace(/; not renewed this time.*$/, "");
    return {
      kind: "refresh",
      at,
      provider: (m[1] || "").trim(),
      pkgProvider: pluginProvider(line),
      msg,
      class: classifyReason(msg),
      fatal: isFatal(m[2]),
    };
  }

  m = /plugin \[(?:warn|error)\]: \S+: (?:auth\.refresh|provider\.models)\S*: (.+not signed in.+)$/.exec(line);
  if (m) {
    return {
      kind: "signout",
      at,
      provider: "",
      pkgProvider: pluginProvider(line),
      msg: m[1].trim(),
      class: "vendor",
      fatal: true,
    };
  }

  m = /gateway: (\S+?)'s call to ([^\s/]+)\/(\S+) on ([^\s]+) failed: (\d{3}) after [^:]*: (.*)$/.exec(line);
  if (m) {
    const hold = /not asked again before (.*?)\)/.exec(m[6]);
    return {
      kind: "call",
      at,
      client: m[1],
      provider: m[4],
      model: m[3],
      code: +m[5],
      msg: m[6].trim(),
      hold: hold ? parseHoldUntil(hold[1], at) : null,
    };
  }

  return null;
}

// 整份日志 → 事件集合（只留窗口内的）。
export function scanLog(text, { now = Date.now(), windowDays = 7 } = {}) {
  const from = now - windowDays * 86_400_000;
  const events = { refresh: [], signout: [], calls: [] };
  for (const line of String(text || "").split("\n")) {
    const ev = parseLine(line);
    if (!ev || ev.at < from) continue;
    if (ev.kind === "refresh") events.refresh.push(ev);
    else if (ev.kind === "signout") events.signout.push(ev);
    else events.calls.push(ev);
  }
  return events;
}
