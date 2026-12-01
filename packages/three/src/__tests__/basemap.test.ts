import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { gcj02ToWgs84, type TileSource } from "@geodive/core";
import { autoTileBudget, basemap, basemapCacheStats, basemapLayer, selectTiles } from "../effects/basemap";
import type { OverlayContext } from "../overlay";
import { createPlaneMapper, plateGeometry, regionShapes } from "../shapes";
import { createTheme } from "../theme";

const center: [number, number] = [108.9, 25.7];
const R = 100;

/**
 * 县级范围的平面上下文。缺省相机在切点正上方俯视;tilt 为相机偏离竖直的角度(弧度),
 * region 为当前层级的经纬度范围(决定 ctx.bounds)。
 */
function planeCtx(options: { tilt?: number; region?: [number, number, number, number]; aspect?: number } = {}): { ctx: OverlayContext; group: THREE.Group } {
  const { tilt = 0, region = [108.2, 25.3, 109.3, 26.0], aspect = 16 / 9 } = options;
  const mapper = createPlaneMapper(center, R);
  const group = new THREE.Group();
  const camera = new THREE.PerspectiveCamera(30, aspect, 0.001, 1000);
  camera.position.set(0, -1.2 * Math.sin(tilt), 1.2 * Math.cos(tilt));
  camera.up.set(0, 0, 1);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const [x0, y0] = mapper.project([region[0], region[1]]);
  const [x1, y1] = mapper.project([region[2], region[3]]);
  const ctx: OverlayContext = {
    mode: "plane",
    group,
    theme: createTheme(),
    scale: 1,
    unitHeight: 0.02,
    position: (p, h = 0) => new THREE.Vector3(...mapper.project(p), h),
    up: () => new THREE.Vector3(0, 0, 1),
    contains: () => true,
    planeXY: (p) => mapper.project(p),
    bounds: { minX: x0, minY: y0, maxX: x1, maxY: y1 },
    maxSurface: 0,
    baseHeight: 0,
    unproject: (x, y) => mapper.unproject(x, y),
    camera: () => camera,
    region: () => undefined,
    resolution: () => ({ width: Math.round(900 * aspect), height: 900 }),
    label: () => {
      throw new Error("not used");
    },
  };
  return { ctx, group };
}

const stubSource = (id: string, crs: TileSource["crs"], loads: string[]): TileSource => ({
  id,
  url: "{z}/{x}/{y}",
  crs,
  maxZoom: 18,
  load: async (t) => {
    loads.push(`${t.z}/${t.x}/${t.y}`);
    return { width: 256, height: 256 } as unknown as ImageBitmap;
  },
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("basemap 图层", () => {
  it("按视野选级别铺瓦片,并带一层粗级别垫底", async () => {
    const { ctx, group } = planeCtx();
    const loads: string[] = [];
    const instance = basemapLayer.create(ctx, basemap([stubSource("a", "wgs84", loads)]));
    instance.tick!(0, 0);
    await flush();
    const meshes = group.getObjectByName("basemap")!.children as THREE.Mesh[];
    expect(meshes.length).toBeGreaterThan(1);
    const zooms = [...new Set(loads.map((k) => Number(k.split("/")[0])))].sort((a, b) => a - b);
    expect(zooms).toHaveLength(2);
    expect(zooms[1] - zooms[0]).toBe(3);
    // 县域视野下的级别应在 8~12 之间(约 1 像素 ≈ 百米量级)
    expect(zooms[1]).toBeGreaterThanOrEqual(8);
    expect(zooms[1]).toBeLessThanOrEqual(12);
    expect(meshes.every((m) => m.raycast !== THREE.Mesh.prototype.raycast)).toBe(true);
    instance.dispose();
    expect(group.children).toHaveLength(0);
  });

  it("GCJ-02 瓦片逐顶点纠偏到 WGS84", async () => {
    const a = planeCtx();
    const b = planeCtx();
    const wgs = basemapLayer.create(a.ctx, basemap([stubSource("w", "wgs84", [])]));
    const gcj = basemapLayer.create(b.ctx, basemap([stubSource("g", "gcj02", [])]));
    wgs.tick!(0, 0);
    gcj.tick!(0, 0);
    const first = (g: THREE.Group) => (g.getObjectByName("basemap")!.children.at(-1) as THREE.Mesh).geometry.attributes.position;
    const pw = first(a.group);
    const pg = first(b.group);
    // 同一瓦片同一顶点:GCJ 版本应位于 gcj02ToWgs84 之后的位置
    const lngLat = a.ctx.unproject(pw.getX(0), pw.getY(0))!;
    const expected = a.ctx.planeXY(gcj02ToWgs84(lngLat))!;
    expect(pg.getX(0)).toBeCloseTo(expected[0], 6);
    expect(pg.getY(0)).toBeCloseTo(expected[1], 6);
    expect(Math.hypot(pg.getX(0) - pw.getX(0), pg.getY(0) - pw.getY(0))).toBeGreaterThan(0);
    wgs.dispose();
    gcj.dispose();
  });

  it("倾斜视角:近处高级别、远处低级别,瓦片数远少于整片统一级别", async () => {
    const { ctx, group } = planeCtx({ tilt: 0.9 });
    const loads: string[] = [];
    const instance = basemapLayer.create(ctx, basemap([stubSource("t", "wgs84", loads)], { maxTiles: 400 }));
    instance.tick!(0, 0);
    await flush();
    const fine = (group.getObjectByName("basemap")!.children as THREE.Mesh[]).filter((m) => m.renderOrder === -99);
    const zooms = new Set(loads.map((k) => Number(k.split("/")[0])));
    expect(zooms.size).toBeGreaterThan(2); // 细瓦片自身就跨多个级别(另有粗级别垫底)
    expect(fine.length).toBeLessThan(120);
    instance.dispose();
  });

  it("铺设范围以视野为准:小区域 + 宽屏也铺满视野,不被 extent × 区域范围截断", async () => {
    // 区域只有约 0.06° 见方(区县量级),视野远大于它
    const { ctx, group } = planeCtx({ region: [108.87, 25.67, 108.93, 25.73], aspect: 3.5 });
    const loads: string[] = [];
    const instance = basemapLayer.create(ctx, basemap([stubSource("v", "wgs84", loads)], { extent: 1.2 }));
    instance.tick!(0, 0);
    await flush();
    // 视野四角对应的地面位置都应被细瓦片覆盖
    const camera = ctx.camera();
    const ray = new THREE.Raycaster();
    const fine = (group.getObjectByName("basemap")!.children as THREE.Mesh[]).filter((m) => m.renderOrder === -99);
    for (const [x, y] of [[-0.95, -0.95], [0.95, -0.95], [-0.95, 0.95], [0.95, 0.95]]) {
      ray.setFromCamera(new THREE.Vector2(x, y), camera);
      const hit = ray.ray.at(-ray.ray.origin.z / ray.ray.direction.z, new THREE.Vector3());
      const covered = fine.some((m) => {
        m.geometry.computeBoundingBox();
        const b = m.geometry.boundingBox!;
        return hit.x >= b.min.x && hit.x <= b.max.x && hit.y >= b.min.y && hit.y <= b.max.y;
      });
      expect(covered).toBe(true);
    }
    instance.dispose();
  });

  it("预算不足时报告 capped,图层只警告一次", async () => {
    const { ctx } = planeCtx({ tilt: 0.9 });
    const source = stubSource("c", "wgs84", []);
    // 模拟俯视:屏幕尺寸逐级减半,z9 时约 256px
    const measure = (t: { z: number }) => ({ size: 256 * 2 ** (9 - t.z), distance: 0 });
    const all = selectTiles(source, [107, 24, 111, 27], { budget: 10_000, targetPx: 362, measure });
    expect(all.capped).toBe(false);
    expect(all.tiles.every(({ tile }) => tile.z === 9)).toBe(true);
    const few = selectTiles(source, [107, 24, 111, 27], { budget: 8, targetPx: 362, measure });
    expect(few.capped).toBe(true);
    expect(few.tiles.length).toBeLessThanOrEqual(8);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const instance = basemapLayer.create(ctx, basemap([source], { maxTiles: 4 }));
    instance.tick!(0, 0);
    instance.tick!(0, 1000); // 相机未变,不重算
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("maxTiles=4");
    warn.mockRestore();
    instance.dispose();
  });

  it("请求超时会释放并发名额,失败瓦片在相机静止时也按退避重试;每个源只警告一次", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ctx, group } = planeCtx();
    let calls = 0;
    const flaky: TileSource = {
      id: "flaky",
      url: "{z}/{x}/{y}",
      maxZoom: 18,
      timeoutMs: 30,
      // 第一轮全部挂起(超时),之后成功
      load: (_t, signal) => {
        calls++;
        if (calls <= 200) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
        return Promise.resolve({ width: 256, height: 256 } as unknown as ImageBitmap);
      },
    };
    const before = basemapCacheStats().timeouts;
    const instance = basemapLayer.create(ctx, basemap([flaky], { maxTiles: 6 }));
    instance.tick!(0, 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(basemapCacheStats().timeouts).toBeGreaterThan(before);
    expect(basemapCacheStats().loading).toBe(0); // 名额已释放
    expect(warn.mock.calls.filter(([m]) => String(m).includes("flaky"))).toHaveLength(1);
    expect(instance.diagnostics!()).toMatchObject({ failing: expect.any(Number), lastError: expect.stringContaining("超时") });

    calls = 1000; // 之后的请求都成功
    await new Promise((r) => setTimeout(r, 1100)); // 首次退避 1s
    instance.tick!(0, 0);
    await new Promise((r) => setTimeout(r, 50));
    const fine = (group.getObjectByName("basemap")!.children as THREE.Mesh[]).filter((m) => m.renderOrder === -99);
    expect(fine.length).toBeGreaterThan(0);
    expect(fine.every((m) => m.visible)).toBe(true);
    expect(instance.diagnostics!()).toMatchObject({ failing: 0, loaded: fine.length });
    warn.mockRestore();
    instance.dispose();
  });

  it("缺省瓦片预算随画布面积与 zoomOffset 变化", () => {
    expect(autoTileBudget(800, 600)).toBe(48); // 小窗口取下限
    expect(autoTileBudget(3840, 1080)).toBeGreaterThan(150);
    expect(Math.abs(autoTileBudget(2296, 958, 256, 1) - 4 * autoTileBudget(2296, 958, 256, 0))).toBeLessThanOrEqual(4);
    expect(autoTileBudget(20000, 20000, 256, 3)).toBe(1500);
  });

  it("basemap() 汇总版权、缺省只在平面显示;同源更新只换样式", () => {
    const spec = basemap([
      { id: "x", url: "", attribution: "© 天地图" },
      { id: "y", url: "", attribution: "© 天地图" },
    ]);
    expect(spec).toMatchObject({ type: "basemap", attribution: "© 天地图", visible: { scenes: ["plane"] } });
    const { ctx } = planeCtx();
    const instance = basemapLayer.create(ctx, spec);
    expect(instance.update!({ ...spec, data: { ...spec.data!, style: { grayscale: 1 } } })).toBe(true);
    expect(instance.update!(basemap([{ id: "z", url: "" }]))).toBe(false);
    instance.dispose();
  });
});

describe("plateGeometry", () => {
  it("小部件降低挤出深度,材质分组保持 0 顶面 / 1 侧面", () => {
    const mapper = createPlaneMapper([110, 20], R);
    const big: [number, number][] = [[109, 19], [111, 19], [111, 21], [109, 21], [109, 19]];
    const islet: [number, number][] = [[112, 16], [112.01, 16], [112.01, 16.01], [112, 16.01], [112, 16]];
    const shapes = regionShapes([[big], [islet]], mapper);
    const geometry = plateGeometry(shapes, 1);
    const z = geometry.attributes.position;
    const depths = new Set<number>();
    for (let i = 0; i < z.count; i++) depths.add(Math.round(z.getZ(i) * 100) / 100);
    expect([...depths].sort()).toEqual([0, 0.12, 1]);
    expect(new Set(geometry.groups.map((g) => g.materialIndex))).toEqual(new Set([0, 1]));
    expect(geometry.groups.reduce((n, g) => n + g.count, 0)).toBe(z.count);
  });
});
