/**
 * 把已下载的 .pbf 文件原地转成 gzip 压缩（文件名、扩展名均不变）
 *
 * 覆盖部署根下的两类 .pbf：
 *   - tiles/  矢量瓦片
 *   - fonts/  glyphs 字体（SDF 字形，同样是 .pbf，同样必须与瓦片保持同一编码约定）
 * sprite/ 下的 .json / .png 不处理（文本/图片交给服务器的常规 gzip 模块）。
 *
 * 与海图文件统一约定：磁盘上的 .pbf 文件本身就是 gzip 字节（魔数 1f 8b），
 * 由瓦片服务返回 Content-Encoding: gzip，浏览器收到后自动解压。
 *
 * 说明：
 *   - 可重复执行，已是 gzip 的文件会跳过；
 *   - 先写 .tmp 再原子重命名，中断不会产生残缺文件；
 *   - 只处理 config.outputDir 下的 tiles/ 与 fonts/，不影响 sprite / style.json。
 *
 * 用法：node gzip-tiles.js
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const config = require("./config");

const CONCURRENCY = 16; // 并发处理文件数
const PROGRESS_EVERY = 5000; // 每处理多少个文件打印一次进度（5000 保证 40 万文件约每 10-30 秒刷一次）

function isGzip(buf) {
  return buf.length > 1 && buf[0] === 0x1f && buf[1] === 0x8b;
}

// 时间戳工具
function nowStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtMB(bytes) {
  return (bytes / 1024 / 1024).toFixed(1) + " MB";
}

// 递归遍历目录，逐条产出 .pbf 文件路径（不一次性收集 40 万个路径）
async function* walkPbf(dir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  // 按名称自然排序（1,2,...,10 而非 1,10,11,...,2）
  entries.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkPbf(p);
    else if (e.isFile() && e.name.endsWith(".pbf")) yield p;
  }
}

// 遍历 tiles/{z}，仅处理 config.minZoom ~ maxZoom 范围内的级别（未配置则全部处理）
async function* walkTiles(tilesDir) {
  if (!fs.existsSync(tilesDir)) return;
  const entries = await fs.promises.readdir(tilesDir, { withFileTypes: true });
  entries.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const z = Number(e.name);
    if (Number.isInteger(z)) {
      if (Number.isFinite(config.minZoom) && z < config.minZoom) continue;
      if (Number.isFinite(config.maxZoom) && z > config.maxZoom) continue;
    }
    yield* walkPbf(path.join(tilesDir, e.name));
  }
}

async function main() {
  const outDir = path.resolve(config.outputDir);
  const tilesDir = path.join(outDir, "tiles");
  const fontsDir = path.join(outDir, "fonts");
  if (!fs.existsSync(tilesDir) && !fs.existsSync(fontsDir)) {
    throw new Error(`瓦片/字体目录均不存在：${outDir}/tiles、${outDir}/fonts`);
  }

  console.log("======================================");
  console.log(" 已下载 .pbf 转 gzip（原地，保留文件名）");
  console.log("======================================");
  console.log(`部署根: ${outDir}`);
  console.log(
    `范围  : ${[tilesDir, fontsDir].filter(fs.existsSync).join("、")}（级别 ${config.minZoom ?? "-"} ~ ${config.maxZoom ?? "-"}）`,
  );
  console.log(`并发  : ${CONCURRENCY}   压缩级别: 9`);
  console.log(
    `进度  : 每 ${PROGRESS_EVERY.toLocaleString()} 个文件输出一行日志`,
  );
  console.log("--------------------------------------");
  console.log(`[${nowStr()}] 开始处理……`);

  const stats = {
    total: 0,
    converted: 0,
    skipped: 0,
    failed: 0,
    before: 0,
    after: 0,
  };
  const startTime = Date.now();
  const iter = walkTiles(tilesDir, fontsDir);

  // 打印一行进度（独立 console.log，保证 Windows 终端可见）
  function printProgress(tag) {
    const elapsed = (Date.now() - startTime) / 1000;
    const rate = elapsed > 0 ? (stats.total / elapsed).toFixed(0) : "?";
    const fmt = (n) => n.toLocaleString("en-US");
    console.log(
      `[${nowStr()}] ${tag}  扫描 ${fmt(stats.total)}  转换 ${fmt(stats.converted)}  ` +
        `跳过 ${fmt(stats.skipped)}  失败 ${stats.failed}  ` +
        `| ${rate} 文件/s  已用 ${elapsed.toFixed(0)}s`,
    );
  }

  async function worker() {
    for (;;) {
      const { value: file, done } = await iter.next();
      if (done) return;
      stats.total++;

      try {
        const raw = await fs.promises.readFile(file);
        if (raw.length === 0 || isGzip(raw)) {
          stats.skipped++;
        } else {
          const gz = zlib.gzipSync(raw, {
            level: zlib.constants.Z_BEST_COMPRESSION,
          });
          const tmp = file + ".tmp";
          await fs.promises.writeFile(tmp, gz);
          await fs.promises.rename(tmp, file);
          stats.converted++;
          stats.before += raw.length;
          stats.after += gz.length;
        }
      } catch (err) {
        stats.failed++;
        if (stats.failed <= 3)
          console.error(`  转换失败: ${file} -> ${err.message}`);
      }

      // 每 PROGRESS_EVERY 个文件打一行；前 200 个文件也打一条确认"脚本活着"
      if (stats.total % PROGRESS_EVERY === 0 || stats.total === 200) {
        printProgress("进行中");
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const totalSec = ((Date.now() - startTime) / 1000).toFixed(1);
  const ratio =
    stats.before > 0 ? ((stats.after / stats.before) * 100).toFixed(1) : "-";
  const fmt = (n) => n.toLocaleString("en-US");

  console.log("--------------------------------------");
  console.log(`[${nowStr()}] 全部完成 ✓`);
  console.log(
    `  扫描 ${fmt(stats.total)}  转换 ${fmt(stats.converted)}  ` +
      `跳过 ${fmt(stats.skipped)}  失败 ${stats.failed}  耗时 ${totalSec}s`,
  );
  if (stats.converted > 0) {
    console.log(
      `  体积 ${fmtMB(stats.before)} → ${fmtMB(stats.after)}（${ratio}%）` +
        `，节省 ${fmtMB(stats.before - stats.after)}`,
    );
  }
  if (stats.failed > 0) {
    console.log(
      "  ⚠ 有文件转换失败，重新执行本脚本会自动重试（已成功的不受影响）",
    );
  }
}

main().catch((err) => {
  console.error("\n执行出错：", err.message);
  process.exit(1);
});
