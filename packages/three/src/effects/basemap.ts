import * as THREE from "three";
import {
  gcj02ToWgs84,
  lngLatToTile,
  tilesInBBox,
  tileToLngLat,
  tileUrl,
  type BasemapLayerData,
  type BasemapStyle,
  type BBox,
  type LayerSpec,
  type LayerVisibility,
  type Position,
  type TexImageSource,
  type TileCoord,
  type TileSource,
} from "@geodive/core";
import { defineOverlay, type OverlayContext } from "../overlay";

export type { BasemapLayerData, BasemapStyle };

/** 便捷构造底图图层规格:自动带上各图层的版权信息,缺省只在平面场景显示。 */
export function basemap(
  sources: TileSource[],
  options: Omit<BasemapLayerData, "sources"> & { id?: string; visible?: LayerVisibility } = {},
): LayerSpec<BasemapLayerData> {
  const { id = "basemap", visible = { scenes: ["plane"] }, ...data } = options;
  const attribution = [...new Set(sources.map((s) => s.attribution).filter(Boolean))].join(" · ") || undefined;
  return { id, type: "basemap", visible, data: { sources, ...data }, attribution };
}

// ── 纹理缓存(跨层级共享:下钻 / 上卷重建图层时不重复下载) ────────────────

interface CacheEntry {
  url: string;
  sourceId: string;
  texture: THREE.Texture | null;
  promise: Promise<THREE.Texture> | null;
  refs: number;
  lastUsed: number;
  failedAt: number;
  /** 连续失败次数(决定退避时长),成功后清零。 */
  failures: number;
  lastError: string | null;
}

const MAX_TEXTURES = 320;
const MAX_CONCURRENT = 8;
const DEFAULT_TIMEOUT_MS = 15_000;
const cache = new Map<string, CacheEntry>();
const queue: Array<{ entry: CacheEntry; run: () => void }> = [];
let active = 0;
const totals = { loaded: 0, failed: 0, timeouts: 0 };
const warnedSources = new Set<string>();

/** 失败后的重试间隔:1s、2s、4s … 封顶 30s。 */
function backoff(failures: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, failures - 1));
}

/** 尚无纹理、没有在途请求,且已过退避期(从未失败的立即可请求)。 */
function due(entry: CacheEntry): boolean {
  return !entry.texture && !entry.promise && (entry.failures === 0 || performance.now() - entry.failedAt > backoff(entry.failures));
}

function pump(): void {
  while (active < MAX_CONCURRENT && queue.length) {
    // 后请求的优先(镜头最新位置),已无人引用的直接丢弃
    const job = queue.pop()!;
    if (job.entry.refs <= 0) {
      job.entry.promise = null;
      continue;
    }
    active++;
    job.run();
  }
}

async function defaultLoad(url: string, signal: AbortSignal): Promise<TexImageSource> {
  const response = await fetch(url, { mode: "cors", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return createImageBitmap(await response.blob());
}

function describeError(error: unknown, timedOut: boolean, timeoutMs: number): string {
  if (timedOut) return `超时(${timeoutMs}ms)`;
  const message = error instanceof Error ? error.message : String(error);
  // 跨域被拦截时浏览器只给出笼统的网络错误
  return error instanceof TypeError ? `${message}(网络错误或跨域被拦截:检查 CORS / 域名白名单 / 代理)` : message;
}

/** 发起(或重新发起)请求。调用前须确认 due(entry)。 */
function request(entry: CacheEntry, source: TileSource, tile: TileCoord): void {
  const timeoutMs = source.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  entry.promise = new Promise<THREE.Texture>((resolve, reject) => {
    queue.push({
      entry,
      run: () => {
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
        const loading = Promise.resolve(source.load ? source.load(tile, controller.signal) : defaultLoad(entry.url, controller.signal));
        // 自定义 load 可能不理会 signal:超时后不再等它
        const timeout = new Promise<never>((_, fail) => controller.signal.addEventListener("abort", () => fail(new Error("timeout"))));
        Promise.race([loading, timeout])
          .then((image) => {
            const texture = new THREE.Texture(image as THREE.Texture["image"]);
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.flipY = false;
            texture.anisotropy = 4;
            texture.needsUpdate = true;
            entry.texture = texture;
            entry.failures = 0;
            entry.lastError = null;
            totals.loaded++;
            resolve(texture);
          })
          .catch((error) => {
            entry.failedAt = performance.now();
            entry.failures++;
            entry.lastError = describeError(error, timedOut, timeoutMs);
            totals.failed++;
            if (timedOut) totals.timeouts++;
            if (!warnedSources.has(source.id)) {
              warnedSources.add(source.id);
              console.warn(`[geodive] 底图瓦片加载失败(${source.id}):${entry.lastError}\n  ${entry.url}\n  失败的瓦片会自动退避重试;持续失败请检查 key、域名白名单、CORS 或内网代理。`);
            }
            reject(error);
          })
          .finally(() => {
            clearTimeout(timer);
            entry.promise = null;
            active--;
            pump();
          });
      },
    });
    pump();
  });
  entry.promise.catch(() => {});
}

function acquire(source: TileSource, tile: TileCoord): CacheEntry {
  const url = tileUrl(source, tile);
  const key = `${source.id}|${url}`;
  let entry = cache.get(key);
  if (!entry) {
    entry = { url, sourceId: source.id, texture: null, promise: null, refs: 0, lastUsed: 0, failedAt: -Infinity, failures: 0, lastError: null };
    cache.set(key, entry);
  }
  entry.refs++;
  entry.lastUsed = performance.now();
  if (due(entry)) request(entry, source, tile);
  evict();
  return entry;
}

function release(entry: CacheEntry): void {
  entry.refs = Math.max(0, entry.refs - 1);
  entry.lastUsed = performance.now();
}

function evict(): void {
  if (cache.size <= MAX_TEXTURES) return;
  const idle = [...cache].filter(([, e]) => e.refs <= 0 && !e.promise).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  for (const [key, e] of idle.slice(0, cache.size - MAX_TEXTURES)) {
    e.texture?.dispose();
    cache.delete(key);
  }
}

/** 全局瓦片缓存状态(排查用;各图层的情况见 SceneHost / GeoScene 的 diagnostics())。 */
export function basemapCacheStats(): { textures: number; loading: number; queued: number; loaded: number; failed: number; timeouts: number } {
  return { textures: [...cache.values()].filter((e) => e.texture).length, loading: active, queued: queue.length, ...totals };
}

// ── 材质:在 MeshBasicMaterial 上注入着色(保留对数深度等内建片段) ───────

interface StyleUniforms {
  uInvert: { value: number };
  uGray: { value: number };
  uTint: { value: THREE.Color };
  uTintAmount: { value: number };
  uBrightness: { value: number };
  uMaxLum: { value: number };
}

function styleUniforms(style: BasemapStyle | undefined, ctx: OverlayContext): StyleUniforms {
  const tint = style?.tint === "accent" ? ctx.theme.accent : style?.tint;
  return {
    uInvert: { value: style?.invert ?? 0 },
    uGray: { value: style?.grayscale ?? 0 },
    uTint: { value: new THREE.Color(tint ?? "#ffffff") },
    uTintAmount: { value: tint ? style?.tintAmount ?? 0.6 : 0 },
    uBrightness: { value: style?.brightness ?? 1 },
    uMaxLum: { value: style?.maxLuminance ?? 0.6 },
  };
}

function tileMaterial(uniforms: StyleUniforms): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform float uInvert;\nuniform float uGray;\nuniform vec3 uTint;\nuniform float uTintAmount;\nuniform float uBrightness;\nuniform float uMaxLum;",
      )
      .replace(
        "#include <map_fragment>",
        `#include <map_fragment>
        vec3 bm = mix(diffuseColor.rgb, 1.0 - diffuseColor.rgb, uInvert);
        float bmLum = dot(bm, vec3(0.299, 0.587, 0.114));
        bm = mix(bm, vec3(bmLum), uGray);
        bm = mix(bm, uTint * bmLum * 1.6, uTintAmount);
        bm *= uBrightness;
        float bmOut = dot(bm, vec3(0.299, 0.587, 0.114));
        if (bmOut > uMaxLum) bm *= uMaxLum / bmOut;
        diffuseColor.rgb = bm;`,
      );
  };
  material.customProgramCacheKey = () => "geo-basemap";
  return material;
}

// ── 图层 ─────────────────────────────────────────────────────────────────

interface TileMesh {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  entry: CacheEntry;
  source: TileSource;
  tile: TileCoord;
  fine: boolean;
  show: (texture: THREE.Texture) => void;
}

/**
 * 缺省瓦片预算:按画布面积估算铺满视野所需的瓦片数(瓦片在屏幕上约为原生尺寸)再留 3 倍余量,
 * zoomOffset 每 +1 需要 4 倍瓦片。大屏与小窗口都不用手工调 maxTiles。
 */
export function autoTileBudget(width: number, height: number, tileSize = 256, zoomOffset = 0): number {
  const n = Math.ceil(((width * height) / (tileSize * tileSize)) * 3 * 4 ** Math.max(0, zoomOffset));
  return Math.max(48, Math.min(1500, n));
}

const SEGMENTS = 16;
const ndc = new THREE.Vector2();
const raycaster = new THREE.Raycaster();

export const basemapLayer = defineOverlay<BasemapLayerData>({
  type: "basemap",
  modes: ["plane"],
  zoomFade: false,
  create(ctx, spec) {
    const group = new THREE.Group();
    group.name = "basemap";
    ctx.group.add(group);
    let data = spec.data ?? { sources: [] };
    let uniforms = styleUniforms(data.style, ctx);
    let opacity = 1;
    const tiles = new Map<string, TileMesh>();
    // 在装饰网格之下;板块设为扁平轮廓时紧贴地表以减少视差错位
    const z = ctx.baseHeight > 0 ? -0.32 * ctx.unitHeight : -0.02 * ctx.unitHeight;
    let lastKey = "";
    let lastRefresh = -Infinity;
    let lastRetry = -Infinity;

    const tileOpacity = () => opacity * (data.style?.opacity ?? 1);

    const buildGeometry = (source: TileSource, tile: TileCoord): THREE.BufferGeometry => {
      const n = SEGMENTS;
      const positions = new Float32Array((n + 1) * (n + 1) * 3);
      const uvs = new Float32Array((n + 1) * (n + 1) * 2);
      for (let j = 0; j <= n; j++) {
        for (let i = 0; i <= n; i++) {
          const u = i / n;
          const v = j / n;
          let p: Position = tileToLngLat(source, tile, u, v);
          // 瓦片内容是 GCJ-02 时,把"瓦片上的位置"纠偏为真实 WGS84 位置再投影
          if (source.crs === "gcj02") p = gcj02ToWgs84(p);
          const [x, y] = ctx.planeXY(p)!;
          const k = j * (n + 1) + i;
          positions.set([x, y, z], k * 3);
          uvs.set([u, v], k * 2); // flipY = false:v = 0 为图像顶行
        }
      }
      const index: number[] = [];
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const a = j * (n + 1) + i;
          const b = a + 1;
          const c = a + n + 1;
          const d = c + 1;
          index.push(a, c, b, b, c, d);
        }
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
      geometry.setIndex(index);
      geometry.computeBoundingSphere();
      return geometry;
    };

    const addTile = (key: string, source: TileSource, tile: TileCoord, order: number, fine: boolean) => {
      const material = tileMaterial(uniforms);
      const mesh = new THREE.Mesh(buildGeometry(source, tile), material);
      mesh.renderOrder = order;
      mesh.visible = false;
      mesh.raycast = () => {}; // 不参与拾取
      group.add(mesh);
      const entry = acquire(source, tile);
      const show = (texture: THREE.Texture) => {
        if (!tiles.has(key)) return;
        material.map = texture;
        material.opacity = tileOpacity();
        material.needsUpdate = true;
        mesh.visible = true;
      };
      if (entry.texture) show(entry.texture);
      else entry.promise?.then(show, () => {});
      tiles.set(key, { mesh, entry, source, tile, fine, show });
    };

    const removeTile = (key: string) => {
      const t = tiles.get(key);
      if (!t) return;
      tiles.delete(key);
      group.remove(t.mesh);
      t.mesh.geometry.dispose();
      t.mesh.material.dispose();
      release(t.entry);
    };

    /**
     * 铺设范围(经纬度):视野与地面的交集。只有看到地平线(部分视线不落地)时才用 extent × 层级范围封顶,
     * 所以任何层级、任何容器宽高比下视野都会铺满;瓦片级别由 measure 按屏幕尺寸逐块决定,与范围大小无关。
     */
    const coverage = (): BBox | null => {
      const camera = ctx.camera();
      const bounds = ctx.bounds;
      if (!bounds) return null;
      camera.updateMatrixWorld();
      group.updateWorldMatrix(true, false);
      const inverse = group.matrixWorld.clone().invert();
      const ex = data.extent ?? 3;
      const cx = (bounds.minX + bounds.maxX) / 2;
      const cy = (bounds.minY + bounds.maxY) / 2;
      const hw = ((bounds.maxX - bounds.minX) / 2) * ex;
      const hh = ((bounds.maxY - bounds.minY) / 2) * ex;
      const limit = { minX: cx - hw, maxX: cx + hw, minY: cy - hh, maxY: cy + hh };
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      let missed = false;
      const N = 6;
      for (let j = 0; j <= N; j++) {
        for (let i = 0; i <= N; i++) {
          ndc.set((i / N) * 2 - 1, (j / N) * 2 - 1);
          raycaster.setFromCamera(ndc, camera);
          const ray = raycaster.ray.clone().applyMatrix4(inverse);
          const t = ray.direction.z < -1e-6 ? (z - ray.origin.z) / ray.direction.z : -1;
          if (t <= 0) {
            missed = true; // 看向地平线以上
            continue;
          }
          const hit = ray.at(t, new THREE.Vector3());
          minX = Math.min(minX, hit.x); maxX = Math.max(maxX, hit.x);
          minY = Math.min(minY, hit.y); maxY = Math.max(maxY, hit.y);
        }
      }
      if (missed || !Number.isFinite(minX)) {
        minX = Math.max(Math.min(minX, limit.minX), limit.minX); maxX = Math.min(Math.max(maxX, limit.maxX), limit.maxX);
        minY = Math.max(Math.min(minY, limit.minY), limit.minY); maxY = Math.min(Math.max(maxY, limit.maxY), limit.maxY);
      }
      if (!(minX < maxX && minY < maxY)) return null;

      // 投影边界非直线:沿四边采样后取经纬度包围盒
      let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
      const S = 8;
      for (let k = 0; k <= S; k++) {
        const f = k / S;
        for (const [x, y] of [[minX + (maxX - minX) * f, minY], [minX + (maxX - minX) * f, maxY], [minX, minY + (maxY - minY) * f], [maxX, minY + (maxY - minY) * f]]) {
          const p = ctx.unproject(x, y)!;
          minLng = Math.min(minLng, p[0]); maxLng = Math.max(maxLng, p[0]);
          minLat = Math.min(minLat, p[1]); maxLat = Math.max(maxLat, p[1]);
        }
      }
      // GCJ-02 偏移最大约 700m,外扩一点保证边缘不缺瓦片
      const pad = 0.01;
      return [minLng - pad, Math.max(-85, minLat - pad), maxLng + pad, Math.min(85, maxLat + pad)];
    };

    /** 瓦片在屏幕上的尺寸(CSS 像素,取投影后最长边)与离屏幕中心的距离;不在视野内返回 null。 */
    const measurer = () => {
      const camera = ctx.camera();
      const { width, height } = ctx.resolution();
      const toCamera = new THREE.Matrix4().multiplyMatrices(camera.matrixWorldInverse, group.matrixWorld);
      const v = new THREE.Vector3();
      const M = 2; // 每边采样 3 点:大瓦片投影后不是直边
      return (source: TileSource, tile: TileCoord): TileMeasure | null => {
        const pts: Array<[number, number]> = [];
        let behind = 0;
        let lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
        for (let j = 0; j <= M; j++) {
          for (let i = 0; i <= M; i++) {
            const xy = ctx.planeXY(tileToLngLat(source, tile, i / M, j / M));
            if (!xy) return null;
            v.set(xy[0], xy[1], z).applyMatrix4(toCamera);
            if (v.z >= -camera.near) {
              behind++;
              pts.push([NaN, NaN]);
              continue;
            }
            v.applyMatrix4(camera.projectionMatrix);
            const px = ((v.x + 1) / 2) * width;
            const py = ((1 - v.y) / 2) * height;
            pts.push([px, py]);
            lo = [Math.min(lo[0], px), Math.min(lo[1], py)];
            hi = [Math.max(hi[0], px), Math.max(hi[1], py)];
          }
        }
        const total = (M + 1) * (M + 1);
        if (behind === total) return null;
        // 一部分在镜头后:无法可靠估计尺寸,按"需要细分"处理(子块会被逐个裁剪)
        if (behind > 0) return { size: Infinity, distance: 0 };
        const margin = 0.05 * Math.max(width, height);
        if (hi[0] < -margin || lo[0] > width + margin || hi[1] < -margin || lo[1] > height + margin) return null;
        let size = 0;
        for (let j = 0; j <= M; j++) {
          for (let i = 0; i <= M; i++) {
            const a = pts[j * (M + 1) + i];
            if (i < M) { const b = pts[j * (M + 1) + i + 1]; size = Math.max(size, Math.hypot(b[0] - a[0], b[1] - a[1]) * M); }
            if (j < M) { const b = pts[(j + 1) * (M + 1) + i]; size = Math.max(size, Math.hypot(b[0] - a[0], b[1] - a[1]) * M); }
          }
        }
        const distance = Math.hypot((lo[0] + hi[0]) / 2 - width / 2, (lo[1] + hi[1]) / 2 - height / 2);
        return { size, distance };
      };
    };

    let warnedCap = false;
    let lastPicked = { capped: false, zooms: [] as number[] };
    const refresh = () => {
      const bbox = coverage();
      const wanted: Array<{ key: string; source: TileSource; tile: TileCoord; order: number; fine: boolean; distance: number }> = [];
      if (bbox) {
        const measure = measurer();
        const { width, height } = ctx.resolution();
        const offset = data.zoomOffset ?? 0;
        data.sources.forEach((source, si) => {
          const target = ((source.tileSize ?? 256) * Math.SQRT2) / 2 ** offset;
          const budget = data.maxTiles ?? autoTileBudget(width, height, source.tileSize ?? 256, offset);
          const picked = selectTiles(source, bbox, { budget, targetPx: target, measure: (t) => measure(source, t) });
          if (si === 0) lastPicked = { capped: picked.capped, zooms: picked.tiles.map((t) => t.tile.z) };
          if (picked.capped && !warnedCap) {
            warnedCap = true;
            console.warn(`[geodive] basemap "${spec.id}":瓦片数达到 maxTiles=${budget},部分区域以较低级别(放大)显示。可调大 maxTiles,或减小 zoomOffset。`);
          }
          for (const { tile, distance } of picked.tiles) wanted.push({ key: `${si}|${tile.z}/${tile.x}/${tile.y}`, source, tile, order: -100 + si * 2 + 1, fine: true, distance });
          // 粗三级(z-3)垫底:精细瓦片未到时先显示模糊版本,数量很少。
          // 只用于最底层:注记等透明叠加层放大 8 倍后是巨大的模糊文字,宁可晚一点出现
          if (si === 0) {
            const seen = new Set<string>();
            for (const { tile, distance } of picked.tiles) {
              const coarse = ancestor(source, tile, Math.max(source.minZoom ?? 0, tile.z - 3));
              const key = `${si}|${coarse.z}/${coarse.x}/${coarse.y}`;
              if (coarse.z === tile.z || seen.has(key)) continue;
              seen.add(key);
              // 不同级别的粗瓦片会相互重叠:级别高的画在上面
              wanted.push({ key, source, tile: coarse, order: -100 + si * 2 + coarse.z / 100, fine: false, distance: distance - 1e6 });
            }
          }
        });
      }
      const keys = new Set(wanted.map((w) => w.key));
      for (const key of [...tiles.keys()]) if (!keys.has(key)) removeTile(key);
      // 加载队列后进先出:远处先入队,屏幕中心与粗瓦片最后入队、最先加载
      wanted.sort((a, b) => b.distance - a.distance);
      for (const w of wanted) if (!tiles.has(w.key)) addTile(w.key, w.source, w.tile, w.order, w.fine);
    };

    const applyStyle = () => {
      const next = styleUniforms(data.style, ctx);
      for (const name of Object.keys(next) as Array<keyof StyleUniforms>) (uniforms[name] as { value: unknown }).value = next[name].value;
      for (const t of tiles.values()) if (t.mesh.material.map) t.mesh.material.opacity = tileOpacity();
    };

    return {
      update(next) {
        const nextData = (next.data ?? { sources: [] }) as BasemapLayerData;
        const same = nextData.sources.length === data.sources.length && nextData.sources.every((s, i) => s.id === data.sources[i].id);
        if (!same) return false;
        data = nextData;
        applyStyle();
        lastKey = "";
        return true;
      },
      tick() {
        const now = performance.now();
        // 仍在画面中的失败瓦片按退避重试(相机静止时也会进行,大屏长时间停留在同一视角)
        if (now - lastRetry > 1000) {
          lastRetry = now;
          for (const t of tiles.values()) {
            if (t.entry.failures > 0 && due(t.entry)) {
              request(t.entry, t.source, t.tile);
              t.entry.promise?.then(t.show, () => {});
            }
          }
        }
        // 相机或画布变化时(节流 150ms)重新选瓦片
        if (now - lastRefresh < 150) return;
        const camera = ctx.camera();
        const { width, height } = ctx.resolution();
        const key = `${camera.matrixWorld.elements.map((v) => v.toFixed(4)).join(",")}|${width}x${height}`;
        if (key === lastKey) return;
        lastKey = key;
        lastRefresh = now;
        refresh();
      },
      diagnostics() {
        const fine = [...tiles.values()].filter((t) => t.fine);
        const failing = fine.filter((t) => t.entry.failures > 0 && !t.entry.texture);
        const zooms = lastPicked.zooms;
        return {
          sources: data.sources.map((s) => s.id),
          tiles: fine.length,
          loaded: fine.filter((t) => t.entry.texture).length,
          loading: fine.filter((t) => t.entry.promise).length,
          failing: failing.length,
          lastError: failing.find((t) => t.entry.lastError)?.entry.lastError ?? null,
          zoom: zooms.length ? [Math.min(...zooms), Math.max(...zooms)] : null,
          capped: lastPicked.capped,
        };
      },
      setOpacity(k) {
        opacity = k;
        for (const t of tiles.values()) if (t.mesh.material.map) t.mesh.material.opacity = tileOpacity();
      },
      dispose() {
        for (const key of [...tiles.keys()]) removeTile(key);
        group.removeFromParent();
        uniforms = styleUniforms(undefined, ctx);
      },
    };
  },
});

export interface TileMeasure {
  /** 屏幕上的尺寸(CSS 像素)。 */
  size: number;
  /** 与屏幕中心的距离(像素),用于加载优先级。 */
  distance: number;
}

export interface SelectOptions {
  /** 瓦片总数上限。 */
  budget: number;
  /** 屏幕尺寸超过该值(像素)的瓦片继续细分。 */
  targetPx: number;
  /** 测量瓦片;不在视野内返回 null。 */
  measure: (tile: TileCoord) => TileMeasure | null;
}

/** 覆盖 bbox 的起始级别:块数不超过 min(16, budget) 的最高级别。 */
function startZoom(source: TileSource, bbox: BBox, budget: number): number {
  const min = source.minZoom ?? 0;
  const max = source.maxZoom ?? 18;
  let z = min;
  const cap = Math.max(1, Math.min(16, budget));
  while (z < max && tilesInBBox(source, bbox, z + 1).length <= cap) z++;
  return z;
}

/** 同一位置的更低级别瓦片(纵横向瓦片数逐级翻倍时为整除;天地图经纬度矩阵的第 0、1 级行数相同,按位置换算)。 */
function ancestor(source: TileSource, tile: TileCoord, z: number): TileCoord {
  if (z >= tile.z) return tile;
  const [lng, lat] = tileToLngLat(source, tile, 0.5, 0.5);
  const [x, y] = lngLatToTile(source, [lng, lat], z);
  return { z, x: Math.floor(x), y: Math.floor(y) };
}

function children(source: TileSource, tile: TileCoord, bbox: BBox): TileCoord[] {
  // 取瓦片内缩一点的范围,避免把相邻瓦片的子块也算进来
  const [w, n] = tileToLngLat(source, tile, 0.001, 0.001);
  const [e, s] = tileToLngLat(source, tile, 0.999, 0.999);
  const inner: BBox = [Math.max(w, bbox[0]), Math.max(s, bbox[1]), Math.min(e, bbox[2]), Math.min(n, bbox[3])];
  if (inner[0] >= inner[2] || inner[1] >= inner[3]) return [];
  return tilesInBBox(source, inner, tile.z + 1);
}

/**
 * 按屏幕尺寸逐块选级(四叉树):从覆盖范围的粗瓦片开始,屏幕上大于 targetPx 的继续细分,直到级别上限或总数达到 budget。
 * 透视倾斜时近处是高级别、远处是低级别,同样的画面需要的瓦片远少于整片统一级别;视野外的瓦片直接裁掉。
 * 预算不足时优先细分屏幕上最大的瓦片,并以 capped 报告。
 */
export function selectTiles(source: TileSource, bbox: BBox, options: SelectOptions): { tiles: Array<{ tile: TileCoord; distance: number }>; capped: boolean } {
  const max = source.maxZoom ?? 18;
  type Item = { tile: TileCoord; size: number; distance: number };
  const open: Item[] = [];
  for (const tile of tilesInBBox(source, bbox, startZoom(source, bbox, options.budget))) {
    const m = options.measure(tile);
    if (m) open.push({ tile, ...m });
  }
  const done: Item[] = [];
  let count = open.length;
  let capped = false;
  while (open.length) {
    // 每次取屏幕上最大的一块
    let best = 0;
    for (let i = 1; i < open.length; i++) if (open[i].size > open[best].size) best = i;
    const item = open.splice(best, 1)[0];
    if (item.size > options.targetPx && item.tile.z < max) {
      const kids: Item[] = [];
      for (const tile of children(source, item.tile, bbox)) {
        const m = options.measure(tile);
        if (m) kids.push({ tile, ...m });
      }
      if (count - 1 + kids.length <= options.budget) {
        count += kids.length - 1;
        open.push(...kids);
        continue;
      }
      capped = true;
    }
    // 镜头后方的瓦片无法细分到底时不保留(它不在画面中)
    if (Number.isFinite(item.size)) done.push(item);
  }
  return { tiles: done.map(({ tile, distance }) => ({ tile, distance })), capped };
}
