# geodive

可插拔的 GIS 地图引擎。它把任意闭合多边形数据组织成一棵可以一直下钻的区域树，从地球到国家、省、县、乡镇、地块都可以，并用 three.js 渲染成"地球 ↔ 立体板块"的大屏场景。

引擎只提供机制，不包含业务数据。用哪份边界、哪家底图、显示什么审图号，都由接入方决定。

[![npm](https://img.shields.io/npm/v/@geodive/core?label=npm%20%40geodive%2Fcore)](https://www.npmjs.com/package/@geodive/core)
[![CI](https://github.com/kongusen/geo-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/kongusen/geo-engine/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@geodive/core)](LICENSE)

```bash
npm install @geodive/core @geodive/three three
```

## 分层

```
┌──────────── 渲染层 @geodive/three ────────────┐
│ GeoScene / SceneHost · 地球与平面转场 · 板块 · 标签      │
│ 内置图层(填色 / 点位 / 飞线 / 柱 / 热力 / 涟漪 / 聚合    │
│ / 瓦片底图)· 叠加图层插件 · 主题                        │
└──────────────▲─────────────────────────────────────────┘
               │ EngineFrame(每次状态变化推送一帧)
┌──────────────┴─────── 引擎层 @geodive/core ─────────┐
│ GeoEngine · 区域树 · 下钻状态机 · 深链接定位 ensurePath  │
│ 图层规格与显隐 · 数据绑定与分级 · 插件 · 投影计算        │
└──────────────▲─────────────────────────────────────────┘
               │ RegionSource / TileSource
┌──────────────┴─────── 数据层 @geodive/data ───────────┐
│ 数据源接口 · 多数据集挂载与编码映射 · 重试 / 超时        │
│ GeoJSON / TopoJSON 导入 · 坐标系转换 · 几何工具          │
│ 内置数据源:static / http / DataV / Natural Earth        │
│ 瓦片描述:天地图 / 高德 / 任意 XYZ                       │
└─────────────────────────────────────────────────────────┘
```

| 包 | 依赖 | 文档 |
|---|---|---|
| `@geodive/data` | 无 | [数据层](packages/data/README.md)：区域数据从哪来、怎么拼接、底图瓦片在哪 |
| `@geodive/core` | `@geodive/data` | [引擎层](packages/core/README.md)：下钻、图层、数据绑定、事件；同时转出 `@geodive/data` 的全部导出 |
| `@geodive/three` | `@geodive/core`，peer `three >= 0.170` | [渲染层](packages/three/README.md)：three.js 场景 |
| `@geodive/all` | 无（可选 peer `three`） | [单文件合集](packages/all/README.md)：上面三个包打成一个自包含的包，适合内网 / 离线交付 |

依赖只向下。只用引擎层的话，可以自己写渲染器，比如 SVG 或 MapLibre：实现 `SceneAdapter.update(frame)` 即可。

## 完整接入示例

下面的例子从地球下钻到国家，再到一级行政区；中国以下用国内行政区划，一直到区县；某个区县下面再挂上业务方自己的边界数据（园区、地块等）；地图下方铺一层天地图底图。

```ts
import {
  GeoEngine, naturalEarthSource, datavSource, staticSource, mount, prefixIds, tianditu,
} from "@geodive/core";                       // @geodive/data 的导出也从这里取
import { SceneHost, basemap } from "@geodive/three";

// 1. 数据层:把几个数据集拼成一棵树
const engine = new GeoEngine({
  sources: [
    naturalEarthSource({ exclude: ["TWN"] }),                                   // 顶层:各国
    mount({ at: "CHN", source: datavSource(), root: "100000", adopt: true }),   // 中国以下用 DataV,国界也用 DataV 的
    mount({ at: "330106", source: staticSource(myPlots), root: "330106", ids: prefixIds("plot:") }),    // 自有地块数据
  ],
  load: { retries: 2, timeoutMs: 15000 },
});

// 2. 引擎层:声明图层
engine.setLayers([
  basemap(tianditu({ key: TIANDITU_KEY, attribution: "© 天地图 GS(XXXX)XXXX号" }), { style: { invert: 1, grayscale: 1, tint: "accent" } }),
  { id: "values", type: "choropleth", data: { values: { "330000": 120, "320000": 80 }, unit: "家" } },
  { id: "labels", type: "label", data: { showValue: true } },
]);

// 3. 渲染层:挂到 DOM
const host = new SceneHost(
  { container: document.getElementById("map")!, engine, theme: { accent: "#22d3ee" }, globe: { land: worldLandRings } },
  { onStatus: (s) => console.log("scene", s) },
);

// 4. 启动,并按地址栏恢复层级(不在树中的区域会自动加载祖先链)
await engine.start();
await engine.drill.restore(new URL(location.href).searchParams.get("region"));
engine.on("drill", () => history.replaceState(null, "", `?region=${engine.drill.serialize()}`));
engine.on("select", ({ region }) => openDetailPanel(region));
```

各层的完整用法见对应包的 README。

## 安装

所有包都发布在 npm 公共仓库，按需要的层级安装：

| 用途 | 安装 |
|---|---|
| 完整能力：数据 + 引擎 + three.js 大屏场景 | `@geodive/core` `@geodive/three` `three` |
| 只要数据层 + 引擎层，自己写渲染器（SVG / MapLibre / Canvas …） | `@geodive/core` |
| 只做数据处理（如在 Node 里预处理边界、转换坐标系） | `@geodive/data` |
| 内网 / 离线交付，或只想要一个依赖 | `@geodive/all` `three`（见[离线 / 内网环境](#离线--内网环境)） |

```bash
# npm
npm install @geodive/core @geodive/three three

# pnpm
pnpm add @geodive/core @geodive/three three

# yarn
yarn add @geodive/core @geodive/three three
```

```ts
import { GeoEngine, datavSource } from "@geodive/core"; // 数据层的导出也从 core 取
import { SceneHost } from "@geodive/three";
```

### 环境要求

- **ESM**：包只提供 ES Module（`"type": "module"`），面向浏览器，使用 Vite / webpack / esbuild / Rollup 等打包工具可直接引用，不需要配置 `transpilePackages`。
- **TypeScript**：自带类型声明，无需另装 `@types`。
- **three.js**：`@geodive/three` 以 peer 依赖方式使用 `three >= 0.170`，由使用方安装并决定版本，避免页面里出现两份 three。
- **数据层**：`@geodive/core` 已经依赖并转出 `@geodive/data` 的全部导出。pnpm 默认不允许引用未直接声明的依赖，所以要么从 `@geodive/core` 导入，要么把 `@geodive/data` 也装上，且版本与 core 保持一致。

### 版本与升级

- 所有包始终同版本发布，升级时一起升：

  ```bash
  pnpm up "@geodive/*" --latest    # npm:npm install @geodive/core@latest @geodive/three@latest
  ```

- 目前处于 0.x，次版本号（0.1 → 0.2）可能包含不兼容改动，建议锁定到补丁范围：`"@geodive/core": "~0.1.0"`。改动说明见 [GitHub Releases](https://github.com/kongusen/geo-engine/releases)。
- 预发布版本发布在 `next` 标签：`npm install @geodive/core@next @geodive/three@next`。
- 每个版本都由 GitHub Actions 从对应 tag 构建，并附带 npm provenance。可以在 npm 包页面查看来源提交，或在项目里运行 `npm audit signatures` 校验。

### 国内镜像

使用 npmmirror 等镜像时，新版本发布后可能要等几分钟到几十分钟才能同步。装不到最新版时：

```bash
npm view @geodive/core version --registry=https://registry.npmmirror.com   # 查看镜像上的版本
npx cnpm sync @geodive/data @geodive/core @geodive/three                      # 触发镜像立即同步
```

也可以临时指定官方源安装：`npm install @geodive/core --registry=https://registry.npmjs.org`。

### 不用打包工具（CDN）

演示、原型或静态页面可以直接用浏览器的 import map 从 CDN 加载，版本号要写死：

```html
<script type="importmap">
{
  "imports": {
    "three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js",
    "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/",
    "@geodive/data": "https://cdn.jsdelivr.net/npm/@geodive/data@0.1.0/dist/index.js",
    "@geodive/core": "https://cdn.jsdelivr.net/npm/@geodive/core@0.1.0/dist/index.js",
    "@geodive/three": "https://cdn.jsdelivr.net/npm/@geodive/three@0.1.0/dist/index.js"
  }
}
</script>
<div id="map" style="position:fixed;inset:0"></div>
<script type="module">
  import { GeoEngine, datavSource } from "@geodive/core";
  import { SceneHost } from "@geodive/three";

  const engine = new GeoEngine({ sources: [datavSource()] });
  new SceneHost({ container: document.getElementById("map"), engine });
  await engine.start();
</script>
```

正式项目建议用打包工具安装，便于锁版本和做 tree-shaking。

### 离线 / 内网环境

用单文件包 `@geodive/all`：数据层、引擎层、渲染层打在一个包里，包内没有对其他 `@geodive` 包的依赖，**一个 `.tgz` + `three` 就能装上，不需要 `overrides`**。

1. 从 [GitHub Releases](https://github.com/kongusen/geo-engine/releases) 下载对应版本的 `geodive-all-x.y.z.tgz`（每次发版自动附上），或在本仓库里 `pnpm pack:to <目录>` 自己打。
2. 放进使用方仓库（如 `vendor/`），引用它：

   ```jsonc
   {
     "dependencies": {
       "@geodive/all": "file:vendor/geodive-all-0.1.3.tgz",
       "three": "0.187.0"
     }
   }
   ```

3. 导入：

   ```ts
   import { GeoEngine, datavSource, SceneHost, basemap } from "@geodive/all"; // 全部能力
   import { GeoEngine } from "@geodive/all/core";                            // 只要数据层 + 引擎层,不加载 three
   ```

升级时只换这一个文件并改版本号。

- **有私有仓库（Nexus / Harbor / Verdaccio）时**更省事：把仓库配置成代理 npmjs，直接 `npm install @geodive/all` 或按层安装 `@geodive/*`；不能代理时，用 `npm publish geodive-all-x.y.z.tgz --registry <私有仓库地址>` 把下载的包推上去，之后升级只改版本号。
- **仍想分包使用**（`@geodive/data` / `core` / `three`）也可以：Releases 里同样附有这三个 `.tgz`，但包之间互相依赖，要同时在 `dependencies` 和 `overrides`（yarn 为 `resolutions`）里都指向本地文件，否则子包会去 registry 找。

## 场景配方

**省级大屏 + 在线底图**：底图不需要调参，任何层级、容器尺寸都铺满视野。

```ts
engine.setLayers([
  basemap(amapTiles(), { style: { invert: 1, grayscale: 1, tint: "accent" }, visible: { minDepth: 2 } }),
  { id: "count", type: "choropleth", data: { values, domain: [0, max] } },   // 计数类数据给 domain,色阶稳定
]);
await host.drillTo("530000");
```

**内网瓦片代理**：URL 模板指向代理即可；代理慢时调大超时，失败的瓦片会自动退避重试。

```ts
xyzTiles("https://tiles.intranet/amap/{z}/{x}/{y}.png", { crs: "gcj02", timeoutMs: 30000, attribution: "© 高德地图" });
```

**列表点选 → 地图定位 → 推数据**：

```ts
await host.drillTo(cityId);                       // 下钻并等转场结束
await host.flyTo({ position: item.position, zoom: 4 });  // 镜头对准选中的点位
engine.setLayers(layersFor(cityId));              // 此时板块已就位,不会被转场覆盖
```

**点位名称只在选中时显示**：`{ type: "marker", data: { markers, labelMode: "active" } }`，选中项设 `active: true`。

**首屏初始化**：

```ts
await engine.start();
await host.drillTo(new URL(location.href).searchParams.get("region") ?? "530000", { timeoutMs: 15000 });
```

## 排查

先打印 `host.diagnostics()`：宿主状态与最近一次失败原因、是否在转场、各图层自报状态（底图瓦片数 / 已加载 / 失败 / 级别 / 是否触达上限）、被忽略的图层、最近错误。

| 现象 | 常见原因与处理 |
|---|---|
| 底图糊、注记像被放大的巨字 | 精细瓦片没加载成功，显示的是垫底的粗瓦片。看控制台 `[geodive] 底图瓦片加载失败` 与 `diagnostics` 里底图的 `failing` / `lastError`：超时调大 `timeoutMs`，跨域检查 CORS / 域名白名单 |
| 底图整体偏糊或偏密 | `zoomOffset` 调整清晰度（+1 更清晰），不要用 `extent` 调 |
| 控制台提示瓦片数达到 `maxTiles` | 画面需要的瓦片超过上限，调大 `maxTiles` 或减小 `zoomOffset` |
| 某个图层没有显示 | `diagnostics().scene.ignoredLayers` 里有它：类型拼错，或自定义插件没有 `registerOverlay` |
| 色阶全一个颜色 / 1 和 2 同色 | 计数类稀疏数据给 `domain: [0, max]`（自动切线性分级），或显式 `method: "linear"` |
| `await` 之后马上推数据被转场覆盖 | 用 `await host.drillTo(id)` 或 `await host.whenIdle()`，不要按 `transitionMs` 猜时间 |
| 大屏黑屏后自己恢复 | WebGL 上下文丢失后 `SceneHost` 自动重建，属正常；频繁出现看 `diagnostics().host.builds` 与显卡驱动 |

## 开发

```bash
pnpm install
pnpm test            # 各包的单元测试(含单文件包的构建校验)
pnpm typecheck
pnpm playground      # http://localhost:5199(离线演示)、/lazy.html(按需加载演示,?tk=<天地图 key>)
pnpm visual-check    # 画面回归:关键转场逐帧检查黑屏 / 白屏 / 空画面,约 1 分钟
pnpm soak --minutes 600 --lose-every 20   # 长时间运行巡检(资源是否持续增长)
```

- 仓库内的包之间直接引用 TS 源码，开发时不需要先构建。打包时 `publishConfig` 会把入口切换到 `dist`（esbuild 打出 ESM，tsc 生成类型声明）。
- `fixtures/` 存放测试和演示页共用的样例数据；`packages/three/playground/` 是开发用的演示页。两者都不会打进发布包。

## 发版

推送 `v*` tag 即发布，流程见 [.github/workflows/release.yml](.github/workflows/release.yml)。

```bash
pnpm version:set 0.2.0          # 所有包统一改版本号
git commit -am "chore: release v0.2.0"
git tag v0.2.0 && git push origin main v0.2.0
```

- 所有包（含单文件合集 `@geodive/all`）始终保持同一版本号，`pnpm version:set` 会一起改。tag 与包版本对不上时发布会直接失败。
- 发布前在 CI 里跑类型检查、单元测试和构建。改了场景或着色器的，打 tag 前先在本地跑 `pnpm visual-check`。
- 预发布版本（如 `v0.2.0-beta.1`）发布到 npm 的 `next` dist-tag，正式版发布到 `latest`。
- 已经发布过的版本会跳过，所以对同一 tag 重跑工作流是安全的。npm 上的版本发布后不能覆盖，内容有改动就升版本号。
- 发布使用 npm trusted publishing（GitHub OIDC），仓库里不保存任何 npm token。首次发布前的一次性配置见 [RELEASING.md](RELEASING.md)。

## 许可

[MIT](LICENSE)
