// 手动跑：node serve.mjs [--port 3524]（默认端口 3524）
// 数据目录走 MAGPIE_CONFIG_DIR 或默认 ~/.config/magpie。
import { startServer } from "./lib/server.mjs";

const argPort = (() => {
  const i = process.argv.indexOf("--port");
  if (i >= 0) {
    const n = Number(process.argv[i + 1]);
    if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  }
  return undefined;
})();

const info = await startServer({ port: argPort });
console.log(`auth-health page service on http://127.0.0.1:${info.port}/ (reused=${info.reused})`);
