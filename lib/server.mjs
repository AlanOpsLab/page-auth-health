// 页面服务：给 magpie 窗口里的「登录健康」页提供 /api/report，并托管 ui/。
// 数据只读两处：配置目录的 plugin-auth.json（只要元数据）+ magpie 的 app.log。绝不外发。
import { createServer } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { scanLog } from "./logparse.mjs";
import { buildReport as buildBoard } from "./report.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const UI_ROOT = join(here, "..", "ui");
const THIS_FILE = fileURLToPath(import.meta.url);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

// magpie 的配置目录：便携安装时宿主以配置目录为 cwd，所以先看 cwd；
// 其次 XDG_CONFIG_HOME，最后 ~/.config/magpie。MAGPIE_CONFIG_DIR 只作显式覆盖。
let CONFIG_OVERRIDE = "";
export function configDir() {
  if (CONFIG_OVERRIDE) return CONFIG_OVERRIDE;
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR;
  try {
    const cwd = process.cwd();
    for (const f of ["plugins.json", "providers.json", "plugin-auth.json"]) {
      if (existsSync(join(cwd, f))) return cwd;
    }
  } catch {}
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && typeof xdg === "string" && xdg !== "" && xdg.includes("magpie")) return join(xdg, "magpie");
  return join(os.homedir(), ".config", "magpie");
}

// magpie 的主日志：macOS 桌面版在 ~/Library/Logs/magpie/app.log。
// 可用 options.logPath 或 MAGPIE_LOG_DIR（目录）覆盖。
let LOG_OVERRIDE = "";
export function resolveLogPath() {
  if (LOG_OVERRIDE) return LOG_OVERRIDE;
  const env = process.env.MAGPIE_LOG_DIR;
  if (env && typeof env === "string" && env !== "") {
    if (env.endsWith(".log")) return env;
    return join(env, "app.log");
  }
  return join(os.homedir(), "Library", "Logs", "magpie", "app.log");
}

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// 日志可能被滚动截断：只读最后 8MB，并从完整行开始。
const LOG_TAIL_BYTES = 8 * 1024 * 1024;
function readLogTail(file) {
  try {
    const size = statSync(file).size;
    if (size <= LOG_TAIL_BYTES) return readFileSync(file, "utf8");
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(LOG_TAIL_BYTES);
      const got = readSync(fd, buf, 0, LOG_TAIL_BYTES, size - LOG_TAIL_BYTES);
      let text = buf.toString("utf8", 0, got);
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
      return text;
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

const AUTH_FILE = () => join(configDir(), "plugin-auth.json");

// 10 秒缓存；/api/report 请求时强制重读，保证打开页面就是最新的。
let cache = null;
let cacheAt = 0;
const CACHE_MS = 10_000;

export function resetCache() {
  cache = null;
  cacheAt = 0;
}

function buildReport({ windowDays } = {}) {
  if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
  const raw = readJsonSafe(AUTH_FILE(), null);
  const now = Date.now();
  const events = scanLog(readLogTail(resolveLogPath()), { now, windowDays });
  const report = {
    ok: raw !== null,
    authFileMissing: raw === null,
    logFound: existsSync(resolveLogPath()),
    logPath: resolveLogPath(),
    report: raw ? buildBoard(raw, events, { now, windowDays }) : null,
  };
  cache = report;
  cacheAt = Date.now();
  return report;
}

// ---- HTTP -------------------------------------------------------------------

const DEFAULT_PORT = 3524;
const PKG = (() => {
  try {
    return JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
  } catch {
    return {};
  }
})();
const BUILD_ID = createHash("sha1")
  .update(readFileSync(THIS_FILE))
  .update(String(PKG.version || ""))
  .digest("hex")
  .slice(0, 10);

// port: 页面服务的端口（0 = 随机，测试用）。configDir: 配置目录。logPath: 日志路径覆盖。
export async function startServer({ port, configDir: given, logPath: givenLog } = {}) {
  CONFIG_OVERRIDE = given && existsSync(join(given, "plugins.json")) ? given : "";
  LOG_OVERRIDE = typeof givenLog === "string" && givenLog !== "" ? givenLog : "";
  resetCache();

  const KEY = randomBytes(24).toString("base64url");
  let actualPort = DEFAULT_PORT;
  let OWN = new Set();
  let HOSTS = new Set();

  const own = (p) => {
    actualPort = p;
    OWN = new Set([`http://127.0.0.1:${p}`, `http://localhost:${p}`]);
    HOSTS = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
  };

  // Host 只认本进程实际监听端口上的 127.0.0.1 和 localhost，挡掉 DNS 重新绑定。
  const hostAllowed = (req) => HOSTS.has(String(req.headers.host || "").toLowerCase());
  // magpie 的插件页面在 sandbox 框架里，导航后 Origin 是字面量 "null"。允许它，但 API 一律要页面口令。
  const originAllowed = (req) => {
    const o = req.headers.origin;
    return o === undefined || o === "null" || OWN.has(o);
  };
  const corsHeaders = (req) => {
    const o = req.headers.origin;
    const h = { vary: "Origin" };
    if (o === "null") h["access-control-allow-origin"] = "null";
    else if (o && OWN.has(o)) h["access-control-allow-origin"] = o;
    return h;
  };
  const send = (res, status, body, type = "application/json; charset=utf-8", withCors = true) => {
    const data = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      ...(withCors ? corsHeaders(res.req) : {}),
      "x-content-type-options": "nosniff",
    });
    res.end(data);
  };
  const keyOK = (req) => {
    const got = Buffer.from(String(req.headers["x-magpie-auth-health-key"] || ""));
    const want = Buffer.from(KEY);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1:" + actualPort);
    const pathname = url.pathname;
    if (!hostAllowed(req)) return send(res, 403, { error: "invalid host" }, undefined, false);
    if (!originAllowed(req)) return send(res, 403, { error: "cross-origin reads are not allowed" });
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        ...corsHeaders(req),
        "access-control-allow-methods": "GET,OPTIONS",
        "access-control-allow-headers": "content-type, x-magpie-auth-health-key",
        "access-control-max-age": "86400",
      });
      return res.end();
    }
    try {
      if (pathname === "/api/ping") {
        return send(res, 200, { ok: true, service: "magpie-auth-health", build: BUILD_ID, port: actualPort });
      }
      if (pathname.startsWith("/api/")) {
        if (!keyOK(req)) return send(res, 401, { error: "unauthorized: send the x-magpie-auth-health-key header" });
        if (pathname === "/api/report") {
          resetCache();
          return send(res, 200, buildReport({ windowDays: 7 }));
        }
        return send(res, 404, { error: "not found" });
      }

      // 静态资源
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\//, "");
      const file = join(UI_ROOT, rel);
      if (!file.startsWith(UI_ROOT)) return send(res, 403, { error: "forbidden" }, undefined, false);
      const data = await readFile(file).catch(() => null);
      if (!data) return send(res, 404, "not found", "text/plain; charset=utf-8", false);
      const type = MIME[extname(file).toLowerCase()] || "application/octet-stream";
      if (rel === "index.html") {
        // 只把注入了口令的 HTML 交给「导航」；跨源 fetch 拿不到它，也就拿不到口令。
        const mode = String(req.headers["sec-fetch-mode"] || "");
        if (mode && mode !== "navigate") return send(res, 403, { error: "cross-origin page read not allowed" }, undefined, false);
        const html = data.toString("utf8").replace("<head>", `<head>\n<meta name="magpie-auth-health-key" content="${KEY}">`);
        return send(res, 200, html, type, false);
      }
      return send(res, 200, data, type, false);
    } catch (err) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {}
        return;
      }
      return send(res, 500, { error: String(err?.message || err) });
    }
  });

  const rawWant = port ?? Number(process.env.MAGPIE_AUTH_HEALTH_PORT);
  // 0 = 让系统挑一个随机端口（测试用）；其余非法值落回默认端口。
  const target = Number.isInteger(rawWant) && rawWant >= 0 && rawWant < 65536 ? rawWant : DEFAULT_PORT;

  // 旧实例（上一版宿主）还占着端口时，先探测是不是本服务；是就直接复用。
  const probe = async (p) => {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/api/ping`, { signal: AbortSignal.timeout(800) });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.service === "magpie-auth-health" ? j : null;
    } catch {
      return null;
    }
  };

  // 先绑定、撞了再探测：正常路径毫秒级 bind；只有端口被占（旧宿主还没释放，
  // 或上一代实例还活着）才等 500ms 探测复用，最多重试 10 秒。
  const bindWithRetry = async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        await new Promise((resolve, reject) => {
          const cleanup = () => {
            server.removeListener("listening", onOk);
            server.removeListener("error", onErr);
          };
          const onOk = () => {
            cleanup();
            own(server.address().port);
            resolve(true);
          };
          const onErr = (e) => {
            cleanup();
            reject(e);
          };
          server.once("listening", onOk);
          server.once("error", onErr);
          server.listen(target, "127.0.0.1");
        });
        return true;
      } catch (e) {
        const code = String(e?.code || "");
        if (code !== "EADDRINUSE" && code !== "EACCES") throw e;
        await new Promise((r) => setTimeout(r, 500));
        const again = await probe(target);
        if (again) {
          own(Number(again.port || target));
          return false; // 旧实例接手了：当作 reused
        }
      }
    }
    throw new Error("port " + target + " still busy after 10s of retries");
  };

  const bound = await bindWithRetry();
  return { port: actualPort, reused: !bound, close: () => server.close() };
}
