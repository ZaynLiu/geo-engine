#!/usr/bin/env node
// 校验单文件包:不残留 @geodive/* 引用;@geodive/all/core 不加载 three;类型声明自洽(严格模式下可编译)。
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist");
const walk = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
const fail = (m) => {
  console.error(`✗ ${m}`);
  process.exit(1);
};

const leaked = walk(dist).filter((f) => /\.(js|d\.ts)$/.test(f) && /["']@geodive\//.test(readFileSync(f, "utf8")));
if (leaked.length) fail(`仍引用 @geodive/*:${leaked.join(", ")}`);

const core = await import(join(dist, "core.js"));
if (typeof core.GeoEngine !== "function" || typeof core.datavSource !== "function") fail("@geodive/all/core 缺少引擎或数据层导出");
const chunkImportsThree = (file, seen = new Set()) => {
  if (seen.has(file)) return false;
  seen.add(file);
  const text = readFileSync(file, "utf8");
  if (/from\s*["']three/.test(text)) return true;
  return [...text.matchAll(/from\s*["'](\.[^"']+)["']/g)].some(([, rel]) => chunkImportsThree(join(dirname(file), rel), seen));
};
if (chunkImportsThree(join(dist, "core.js"))) fail("@geodive/all/core 间接引用了 three");

const full = readFileSync(join(dist, "index.js"), "utf8");
if (!/from\s*["']three["']/.test(full) && !walk(dist).some((f) => f.endsWith(".js") && /from\s*["']three["']/.test(readFileSync(f, "utf8")))) fail("全量入口没有引用 three(打包配置异常)");

const tmp = mkdtempSync(join(tmpdir(), "geodive-verify-"));
writeFileSync(
  join(tmp, "use.ts"),
  `import { GeoEngine, SceneHost, basemap, type MarkerLayerData } from ${JSON.stringify(join(dist, "index.js"))};
import { GeoEngine as CoreEngine } from ${JSON.stringify(join(dist, "core.js"))};
const m: MarkerLayerData = { markers: [], labelMode: "hover" };
export { GeoEngine, SceneHost, basemap, CoreEngine, m };
`,
);
const tsc = join(here, "node_modules", ".bin", "tsc");
try {
  execFileSync(tsc, ["--noEmit", "--strict", "--module", "esnext", "--moduleResolution", "bundler", "--target", "es2022", "--lib", "es2022,dom", join(tmp, "use.ts")], { stdio: "pipe", cwd: here });
} catch (error) {
  fail(`类型声明无法编译:\n${error.stdout}`);
}
console.log("✓ @geodive/all 单文件包校验通过");
