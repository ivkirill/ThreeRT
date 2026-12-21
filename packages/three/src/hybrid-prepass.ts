import * as THREE from "three/webgpu";
import { mrt, negateOnBackSide, normalWorldGeometry, output, positionWorld, uniform, vec3, vec4 } from "three/tsl";
import { cutout as hasCutout, type Surface } from "./hybrid-sections.ts";
import { sourceGraph } from "./hybrid-source.ts";
import {
  packNormal,
  createReceiver,
  receiverRoughness,
  reflectionSurface,
  materialAlbedo,
  syncReceiver,
  updatesMaterial,
} from "./hybrid-receiver.ts";
import { surfaceLayout } from "./hybrid-gbuffer.ts";
import type { MotionTable } from "./hybrid-temporal.ts";

type Entry = {
  frame: number;
  version: number;
  material: THREE.MeshBasicNodeMaterial | THREE.MeshStandardNodeMaterial;
  origin?: THREE.Node | null;
};

// Three invokes these callbacks for every renderer.render/renderObject.
// The geometry pass is internal: a second call can advance simulation,
// render a portal recursively, or hand a game's uniforms a normal material.
// Restore even inherited properties and their exact descriptors on failure.
export function mutePrepassCallbacks(object: THREE.Object3D) {
  const proto = THREE.Object3D.prototype;
  if (object.onBeforeRender === proto.onBeforeRender && object.onAfterRender === proto.onAfterRender) return;
  const restore: (()=>void)[] = [];
  for (const key of ["onBeforeRender","onAfterRender"] as const) {
    if (object[key] === proto[key]) continue;
    const d = Object.getOwnPropertyDescriptor(object,key);
    if (d && !d.configurable && !d.writable) continue;
    if (!d && !Object.isExtensible(object)) continue;
    Object.defineProperty(object,key,{value:proto[key],configurable:d?.configurable ?? true,writable:true});
    restore.push(()=>{ if (d) Object.defineProperty(object,key,d); else Reflect.deleteProperty(object,key); });
  }
  return () => { for (const reset of restore) reset(); };
}

// Thin surfaces have an independent render context and bundle identity.
export const paneMRT = mrt({ output });

const cutoutNodes = ["alphaTestNode", "maskNode", "colorNode", "opacityNode"] as const;

// Shared by side and shading for ordinary draws. A group needs the source
// material's own motion index. For cutouts use Three's normal diffuse/alpha
// setup, then replace only outputNode. fragmentNode would bypass discard.
export class NormalMaterials {
  readonly pane: boolean;
  constructor(pane = false) { this.pane = pane; }
  private readonly entries = new Map<number | string, Entry>();
  private frame = 0;
  private origins = false;
  private attachments = false;
  private cachePerFrame = false;

  private surfaces?: ReadonlySet<THREE.Material>;
  private albedos?: ReadonlySet<THREE.Material>;

  begin(layout = surfaceLayout(), sources?: {
    reflectionSurfaces?: ReadonlySet<THREE.Material>;
    albedoSurfaces?: ReadonlySet<THREE.Material>;
  }, cachePerFrame = false) {
    this.frame++;
    this.origins = layout.origins;
    this.surfaces = layout.guide ? sources?.reflectionSurfaces : undefined;
    this.albedos = layout.albedo ? sources?.albedoSurfaces : undefined;
    this.attachments = layout.names.length > 1;
    this.cachePerFrame = cachePerFrame;
  }

  get(
    source: THREE.Material,
    geometry: THREE.BufferGeometry,
    grouped: boolean,
    motion?: MotionTable,
    discards = false,
    vertices?: { delta?: THREE.Node<"vec3">; position?: THREE.Node<"vec3"> },
    object?: THREE.Object3D
  ) {
    const delta = vertices?.delta;
    const position = vertices?.position;
    const mat = source as THREE.MeshStandardMaterial;
    const flat = !!mat.flatShading || !geometry.hasAttribute("normal");
    const cutout = hasCutout(mat) || discards;
    const origin = this.origins ? ((source as Surface).receivedShadowPositionNode ?? null) : null;
    const surface = !!this.surfaces?.has(source) && !updatesMaterial(object);
    const albedo = !!this.albedos?.has(source) && !updatesMaterial(object);
    const shaded = surface || albedo;
    const coat = shaded && ((source as Surface).clearcoat > 0 || (source as Surface).clearcoatNode);
    // 48 geometry variants per material and shading output combination.
    const base = mat.side + (flat ? 3 : 0) + (grouped ? 6 : 0) + (cutout ? 12 : 0) + (this.attachments ? 24 : 0);
    const flags = Number(surface) + 2 * Number(albedo) + (coat ? 4 : 0);
    const variant = grouped || cutout || origin || shaded ? base + 48 * (flags + 8 * (mat.id + 1)) : base;
    const key = delta || position ? variant + ":" + (delta?.id ?? "") + ":" + (position?.id ?? "") : variant;
    let entry = this.entries.get(key);
    if (!entry) {
      const normal = shaded ? createReceiver(source) : new THREE.MeshBasicNodeMaterial();
      normal.side = mat.side;
      if (position) normal.positionNode = position;
      normal.fog = normal.toneMapped = false;
      // Geometry and coverage only. MeshBasicNodeMaterial normally sets
      // lights=true even though its outgoing color is unlit.
      normal.lights = false;
      Object.assign(normal, { flatShading: flat });
      const group = grouped ? mat : undefined;
      const width = uniform(1).onObjectUpdate(({ object }) => {
        const m = group ?? ((object as THREE.Mesh).material as THREE.MeshStandardMaterial);
        return receiverRoughness(m);
      });
      const n = flat ? normalWorldGeometry : negateOnBackSide(normalWorldGeometry);
      const metal = this.pane && uniform(0).onObjectUpdate(({ object }) => {
        const m = group ?? ((object as THREE.Mesh).material as THREE.MeshStandardMaterial);
        return m.metalness ?? 0;
      });
      const data = motion ? motion.pack(n, group) : metal ? vec4(packNormal(n), metal, width) : vec4(n, width);
      if (cutout || this.attachments) normal.outputNode = data;
      else normal.fragmentNode = data;
      this.entries.set(key, (entry = { frame: -1, version: source.version, material: normal }));
    }
    const normal = entry.material;
    if (this.cachePerFrame && entry.frame === this.frame) return normal;
    entry.frame = this.frame;
    if (shaded) {
      if (entry.version !== source.version) {
        normal.needsUpdate = true;
        entry.version = source.version;
      }
      syncReceiver(normal as THREE.MeshStandardNodeMaterial, source, cutout, albedo);
    }
    if (entry.origin !== origin) {
      entry.origin = origin;
      normal.mrtNode =
        origin || delta || shaded
          ? mrt({
              ...(origin
                ? { shadowDelta: vec4(vec3(sourceGraph(source, origin) as THREE.Node<"vec3">).sub(positionWorld), 1) }
                : {}),
              ...(delta ? { vertexDelta: vec4(delta, 1) } : {}),
              ...(surface ? { reflectionSurface: reflectionSurface(source) } : {}),
              ...(albedo ? { materialAlbedo: materialAlbedo(source) } : {}),
            })
          : null;
      normal.needsUpdate = true;
    }
    if (cutout) {
      if (normal.alphaHash !== mat.alphaHash || normal.alphaToCoverage !== mat.alphaToCoverage ||
          normal.wireframe !== !!mat.wireframe) {
        normal.alphaHash = mat.alphaHash;
        normal.alphaToCoverage = mat.alphaToCoverage;
        normal.wireframe = !!mat.wireframe;
        normal.needsUpdate = true;
      }
      if (normal.map !== mat.map || normal.alphaMap !== mat.alphaMap || normal.vertexColors !== mat.vertexColors) {
        normal.map = mat.map;
        normal.alphaMap = mat.alphaMap;
        normal.vertexColors = mat.vertexColors;
        normal.needsUpdate = true;
      }
      if ((source as THREE.NodeMaterial).isNodeMaterial) {
        const graph = source as Surface;
        for (let i = 0; i < cutoutNodes.length; i++) {
          const slot = cutoutNodes[i];
          // A custom fragment replaces the entire diffuse flow. Evaluate
          // just that graph in the override so its control flow still runs.
          const value = graph.fragmentNode && discards ? (slot === "colorNode" ? graph.fragmentNode : null) : graph[slot];
          const node = value ? sourceGraph(source, value) : null;
          if (normal[slot] !== node) {
            Object.assign(normal, { [slot]: node });
            normal.needsUpdate = true;
          }
        }
      }
      normal.alphaTest = mat.alphaTest;
      normal.opacity = mat.opacity;
    }
    return normal;
  }

  end(retained?: ReadonlySet<THREE.Material>) {
    this.cachePerFrame = false;
    for (const [key, entry] of this.entries) {
      if ((typeof key === "string" || key >= 48) && this.frame - entry.frame > 1 && !retained?.has(entry.material)) {
        entry.material.dispose();
        this.entries.delete(key);
      }
    }
  }

  dispose() {
    for (const entry of this.entries.values()) entry.material.dispose();
    this.entries.clear();
  }
}
