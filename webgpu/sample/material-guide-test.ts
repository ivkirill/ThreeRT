// Inspect the actual integer attachment, including the material-independent
// default written by unshaded draws in the same prepass.
import * as T from "three/webgpu";
import { float, vec3 } from "three/tsl";
import { normalTarget, surfaceLayout } from "../../packages/three/src/hybrid-gbuffer.ts";
import { NormalMaterials } from "../../packages/three/src/hybrid-prepass.ts";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const backend = renderer.backend as unknown as {
    device: GPUDevice;
    get(texture: T.Texture): { texture: GPUTexture };
  };
  const { device } = backend;
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 8);
  camera.position.z = 2;
  const scene = new T.Scene();
  const geo = new T.PlaneGeometry(2, 2);
  const plane = new T.Mesh<T.PlaneGeometry, T.Material>(geo, new T.MeshBasicMaterial());
  scene.add(plane);
  const layout = surfaceLayout({ guide: true, albedo: true });
  const target = normalTarget(layout);
  target.setSize(16, 16);
  const normals = new NormalMaterials();
  renderer.setMRT(layout.mrt);
  renderer.setRenderTarget(target);
  const read = device.createBuffer({ size: 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  async function pixel(m: T.Material, eligible = true) {
    const materials = new Set(eligible ? [m] : []);
    normals.begin(layout, { albedoSurfaces: materials, reflectionSurfaces: materials });
    plane.material = normals.get(m, geo, false);
    renderer.render(scene, camera);
    const encoder = device.createCommandEncoder();
    const texture = backend.get(target.materialAlbedo!).texture;
    encoder.copyTextureToBuffer({ texture, origin: [8, 8] }, { buffer: read }, [1, 1]);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const bytes = [...new Uint8Array(read.getMappedRange())];
    read.unmap();
    return bytes;
  }
  const map = new T.DataTexture(new Uint8Array([32, 64, 192, 255]), 1, 1);
  map.needsUpdate = true;
  const painted = new T.MeshStandardMaterial({ map, roughness: 0.2 });
  const p = await pixel(painted);
  if (p[0] !== 32 || p[1] !== 64 || p[2] !== 192 || p[3] !== 0 || p[4] < 7 || p[4] > 12 || p[7] !== 255)
    throw Error("dielectric " + p);
  const metal = new T.MeshStandardNodeMaterial();
  metal.colorNode = vec3(1, 0.25, 0);
  metal.metalnessNode = float(1);
  metal.roughness = 0.2;
  const q = await pixel(metal);
  if (q[0] || q[1] || q[2] || q[3] !== 255 || q[4] < 225 || q[5] < 50 || q[5] > 65 || q[6] > 1 || q[7] !== 255)
    throw Error("metal " + q);
  painted.color.setRGB(0, 0, 0);
  const black = await pixel(painted);
  if (black[0] || black[1] || black[2] || black[7] !== 255) throw Error("black " + black);
  const missing = await pixel(painted, false);
  if (missing.some(Boolean)) throw Error("stale guide " + missing);
  console.log("material guide checks passed", JSON.stringify({ p, q, black, missing }));
  __native.sys.exit(0);
}
main().catch(e => {
  console.error(String(e), e.stack);
  __native.sys.exit(1);
});
