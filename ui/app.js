// 看板逻辑：取 /api/report，渲染账号卡片和 hold 表。60 秒自动刷新。
(() => {
  const q = new URLSearchParams(location.search);
  const lang = String(q.get("lang") || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
  if (q.get("theme") === "dark") document.documentElement.dataset.theme = "dark";
  else if (q.get("theme") === "light") document.documentElement.dataset.theme = "light";

  const T = {
    zh: {
      title: "登录健康",
      accounts: "账号",
      holds: "模型 hold（未解开）",
      totals: {
        accounts: "账号",
        expired: "已过期",
        expiring: "临期",
        unknown: "未知有效期",
        failures7d: "7天续期失败",
        vendor7d: "厂商拒绝",
        activeHolds: "活跃hold",
      },
      status: {
        ok: "有效",
        expiring: "临期",
        expired: "已过期",
        unknown: "未知",
        api: "API 密钥",
      },
      class: { network: "网络", vendor: "厂商", other: "其它" },
      vendorBadge: "需重新登录",
      sharedNote: "该服务的多账号共享此记录",
      never: "没失败过",
      noHolds: "近 7 天没有未解开的模型 hold。",
      built: (t) => `数据时间 ${t}`,
      refreshIn: (s) => `${s}s 后刷新`,
      authMissing: "读不到 plugin-auth.json（配置目录里没有这个文件）。",
      logMissing: "读不到 magpie 的 app.log；可用插件选项 logPath 指定路径。",
      remaining: (ms) => (ms > 0 ? `剩 ${span(ms)}` : `已过期 ${span(-ms)}`),
      forever: "不限",
      unknownExp: "厂商未给出有效期",
    },
    en: {
      title: "Auth Health",
      accounts: "Accounts",
      holds: "Model holds (active)",
      totals: {
        accounts: "Accounts",
        expired: "Expired",
        expiring: "Expiring",
        unknown: "Unknown expiry",
        failures7d: "Renewal fails 7d",
        vendor7d: "Vendor-refused",
        activeHolds: "Active holds",
      },
      status: {
        ok: "Valid",
        expiring: "Expiring",
        expired: "Expired",
        unknown: "Unknown",
        api: "API key",
      },
      class: { network: "network", vendor: "vendor", other: "other" },
      vendorBadge: "Re-login required",
      sharedNote: "record shared by multiple accounts of this provider",
      never: "no failures",
      noHolds: "No unresolved model holds in the last 7 days.",
      built: (t) => `Data at ${t}`,
      refreshIn: (s) => `refresh in ${s}s`,
      authMissing: "plugin-auth.json not found in the config directory.",
      logMissing: "magpie's app.log not found; set the logPath plugin option.",
      remaining: (ms) => (ms > 0 ? `${span(ms)} left` : `expired ${span(-ms)} ago`),
      forever: "none",
      unknownExp: "vendor gives no expiry",
    },
  }[lang];

  function span(ms) {
    const m = Math.floor(ms / 60000);
    if (m < 1) return "<1 分钟".replace("<1 分钟", lang === "zh" ? "不到 1 分钟" : "under a minute");
    if (m < 60) return lang === "zh" ? `${m} 分钟` : `${m} min`;
    const h = Math.floor(m / 60);
    if (h < 48) return lang === "zh" ? `${h} 小时 ${m % 60} 分` : `${h}h ${m % 60}m`;
    const d = Math.floor(h / 24);
    return lang === "zh" ? `${d} 天 ${h % 24} 小时` : `${d}d ${h % 24}h`;
  }

  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  const key = document.querySelector('meta[name="magpie-auth-health-key"]')?.content || "";
  const $ = (id) => document.getElementById(id);

  let timer = null;

  async function load() {
    let data;
    try {
      const r = await fetch("/api/report", { headers: { "x-magpie-auth-health-key": key } });
      if (r.status === 401) return location.reload(); // 口令轮换了：整页重新导航拿新的。
      data = await r.json();
    } catch {
      return;
    }
    render(data);
  }

  function render(data) {
    document.title = T.title;
    $("title").textContent = T.title;

    const notice = $("notice");
    const notes = [];
    if (data.authFileMissing) notes.push(T.authMissing);
    if (!data.logFound) notes.push(T.logMissing);
    notice.hidden = notes.length === 0;
    notice.textContent = notes.join(" ");
    notice.className = "notice";

    if (!data.report) {
      $("accounts").innerHTML = `<div class="empty">${esc(T.authMissing)}</div>`;
      $("totals").innerHTML = "";
      $("holds-section").hidden = true;
      return;
    }

    const rep = data.report;
    const tt = rep.totals;
    $("totals").innerHTML = [
      ["accounts", tt.accounts, ""],
      ["expired", tt.expired, tt.expired ? "bad" : ""],
      ["expiring", tt.expiring, tt.expiring ? "warn" : ""],
      ["unknown", tt.unknown, ""],
      ["failures7d", tt.failures7d, tt.failures7d ? "warn" : ""],
      ["vendor7d", tt.vendor7d, tt.vendor7d ? "bad" : ""],
      ["activeHolds", tt.activeHolds, tt.activeHolds ? "warn" : ""],
    ]
      .map(([k, v, cls]) => `<span class="stat ${cls}"><b>${v}</b>${esc(T.totals[k])}</span>`)
      .join("");

    $("accounts-h").textContent = T.accounts;
    if (!rep.accounts.length) {
      $("accounts").innerHTML = `<div class="empty">—</div>`;
    } else {
      $("accounts").innerHTML = rep.accounts.map(card).join("");
    }

    // hold 表
    $("holds-h").textContent = T.holds;
    $("holds-section").hidden = !rep.holds.length;
    if (rep.holds.length) {
      $("holds").querySelector("tbody").innerHTML = rep.holds
        .map((h) => {
          const left = h.until - data.report.builtAt;
          return `<tr>
            <td>${esc(h.provider)}</td>
            <td>${esc(h.model)}</td>
            <td class="num">${esc(T.remaining(left))}</td>
            <td class="num">${h.count}</td>
            <td class="num">${esc(timeShort(h.lastAt))}</td>
          </tr>`;
        })
        .join("");
      $("th-provider").textContent = T.totals.accounts;
      $("th-model").textContent = lang === "zh" ? "模型" : "Model";
      $("th-until").textContent = lang === "zh" ? "解禁" : "Until";
      $("th-count").textContent = lang === "zh" ? "次数" : "Hits";
      $("th-last").textContent = lang === "zh" ? "最近" : "Last";
    }

    $("built").textContent = T.built(new Date(rep.builtAt).toLocaleString());
  }

  function timeShort(at) {
    const d = new Date(at);
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function card(a) {
    const st = T.status[a.status] || a.status;
    const chipCls = a.status === "ok" ? "ok" : a.status === "api" ? "info" : a.status === "expiring" ? "warn" : a.status === "expired" ? "bad" : "";
    const countCls = a.status === "ok" ? "ok" : a.status === "api" ? "dim" : a.status === "expiring" || a.status === "unknown" ? "warn" : "bad";

    let count;
    if (a.status === "api") count = `<span class="count dim">API</span>`;
    else if (a.status === "unknown") count = `<span class="count warn" title="${esc(T.unknownExp)}">? ${esc(lang === "zh" ? "有效期" : "expiry")}</span>`;
    else count = `<span class="count ${countCls}">${esc(T.remaining(a.expiresInMs))}</span>`;

    const f = a.failures7d;
    const err = a.lastFailure
      ? `<div class="err ${a.lastFailure.class === "network" ? "network" : ""}" title="${esc(a.lastFailure.msg)}">${esc(a.lastFailure.msg)}</div>`
      : "";

    const meta = [];
    if (f > 0) {
      const parts = [];
      if (a.network7d) parts.push(`${T.class.network} ${a.network7d}`);
      if (a.vendor7d) parts.push(`${T.class.vendor} ${a.vendor7d}`);
      meta.push(`${f} ${lang === "zh" ? "次失败 / 7天" : "fails / 7d"}${parts.length ? `（${parts.join(" · ")}）` : ""}`);
      meta.push(timeShort(a.lastFailure.at));
    } else {
      meta.push(T.never);
    }
    if (a.shared) meta.push(T.sharedNote);

    const vendor = a.vendor7d ? `<span class="chip bad">${esc(T.vendorBadge)}</span>` : "";

    return `<div class="card">
      <div class="row">
        <span class="chip ${chipCls}">${esc(st)}</span>
        <span class="name">${esc(a.provider)}</span>
        ${vendor}
        ${count}
      </div>
      <div class="who">${esc(a.name || a.id)}</div>
      ${err}
      <div class="meta">${meta.map((m) => `<span>${esc(m)}</span>`).join("")}</div>
    </div>`;
  }

  const REFRESH_S = 60;
  let left = REFRESH_S;
  setInterval(() => {
    left -= 1;
    if (left <= 0) {
      left = REFRESH_S;
      load();
    }
    $("refresh-in").textContent = T.refreshIn(left);
  }, 1000);

  load();
})();
