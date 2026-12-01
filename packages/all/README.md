# @geodive/all（单文件合集）

[`@geodive/data`](../data/README.md)、[`@geodive/core`](../core/README.md)、[`@geodive/three`](../three/README.md) 打成的一个自包含包。API 与分包完全相同，只是从一个地方导入。

适合这些场景：

- **内网 / 离线交付**：一个 `.tgz` + `three` 就能装上。包内不依赖其他 `@geodive` 包，不需要 `overrides`。
- 只想在 `package.json` 里维护一个依赖。

能访问 npm、并且只用部分层级时（比如只要引擎层），按层安装分包更合适，见[仓库首页](https://github.com/kongusen/geo-engine#安装)。

## 安装

```bash
npm install @geodive/all three
```

离线环境从 [GitHub Releases](https://github.com/kongusen/geo-engine/releases) 下载 `geodive-all-x.y.z.tgz`：

```jsonc
{
  "dependencies": {
    "@geodive/all": "file:vendor/geodive-all-0.1.3.tgz",
    "three": "0.187.0"
  }
}
```

## 入口

| 入口 | 内容 | 需要 three |
|---|---|---|
| `@geodive/all` | 数据层 + 引擎层 + three.js 渲染层 | 是 |
| `@geodive/all/core` | 数据层 + 引擎层（自己写渲染器，或在 Node / Worker 里做数据处理） | 否 |

```ts
import { GeoEngine, datavSource, SceneHost, basemap } from "@geodive/all";
import { GeoEngine as Engine } from "@geodive/all/core"; // 与上面是同一个类,两个入口共享一份引擎代码
```

- `three` 是可选的 peer 依赖：只用 `@geodive/all/core` 时不需要安装。
- 自带完整类型声明。
- 版本号与 `@geodive/*` 同步，内容与同版本的分包一致。

各层用法见：[数据层](../data/README.md) · [引擎层](../core/README.md) · [渲染层](../three/README.md)。

## 许可

[MIT](LICENSE)
