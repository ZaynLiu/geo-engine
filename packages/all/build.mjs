#!/usr/bin/env node
// 把 @geodive/data + core + three 打成一个自包含的包:
// - JS:esbuild 两个入口(index 全量 / core 无 three),代码拆分共享同一份引擎代码,只把 three 留作外部依赖;
// - 类型:复制三个包的 .d.ts,把 "@geodive/*" 改写为包内相对路径,包内不再引用任何 @geodive 包。
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const packages = join(here, "..");
const dist = join(here, "dist");
const LAYERS = ["data", "core", "three"];

// 子包的类型声明由各自的 build 生成;单独构建本包时补齐
if (LAYERS.some((p) => !existsSync(join(packages, p, "dist", "index.d.ts")))) {
  execFileSync("pnpm", ["--filter", "@geodive/data", "--filter", "@geodive/core", "--filter", "@geodive/three", "build"], { stdio: "inherit", cwd: here });
}

rmSync(dist, { recursive: true, force: true });
await build({
  entryPoints: { index: join(here, "entry/index.ts"), core: join(here, "entry/core.ts") },
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  sourcemap: true,
  external: ["three", "three/*"],
  outdir: dist,
  chunkNames: "chunks/[name]-[hash]",
  logLevel: "warning",
});

const walk = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
for (const layer of LAYERS) {
  const from = join(packages, layer, "dist");
  const to = join(dist, "types", layer);
  for (const file of walk(from).filter((f) => f.endsWith(".d.ts"))) {
    const target = join(to, relative(from, file));
    mkdirSync(dirname(target), { recursive: true });
    const text = readFileSync(file, "utf8").replace(/(["'])@geodive\/(data|core|three)\1/g, (_, q, name) => {
      let rel = relative(dirname(target), join(dist, "types", name, "index.js"));
      if (!rel.startsWith(".")) rel = `./${rel}`;
      return `${q}${rel}${q}`;
    });
    writeFileSync(target, text);
  }
}
writeFileSync(join(dist, "index.d.ts"), 'export * from "./types/core/index.js";\nexport * from "./types/three/index.js";\n');
writeFileSync(join(dist, "core.d.ts"), 'export * from "./types/core/index.js";\n');
cpSync(join(packages, "..", "LICENSE"), join(here, "LICENSE"));
console.log(`@geodive/all 构建完成:${walk(dist).filter((f) => f.endsWith(".js")).map((f) => relative(here, f)).join(", ")}`);
