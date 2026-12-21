// The camera and its reflection guide use Three's resolved surface variables.
// No scene lighting or post-processing is evaluated in the guide pass.
import * as T from "three/webgpu";
import {
  cameraViewMatrix,
  clearcoat,
  clearcoatNormalView,
  clearcoatRoughness,
  deltaTime,
  diffuseContribution,
  EnvironmentBRDF,
  F_Schlick,
  float,
  frameId,
  metalness,
  mix,
  normalView,
  normalWorld,
  positionViewDirection,
  roughness,
  specularColorBlended,
  specularF90,
  time,
  vec2,
  vec3,
  vec4,
  wgslFn,
} from "three/tsl";
import { sourceGraph } from "./hybrid-source.ts";
import { flow } from "./three-compat.ts";

type Surface = T.MeshPhysicalNodeMaterial & T.MeshPhysicalMaterial;

export function packNormal(n: T.Node<"vec3">) {
  const upper = n.xy.div(n.abs().dot(vec3(1)).max(1e-8));
  const signs = vec2(n.x.greaterThanEqual(0).select(1, -1), n.y.greaterThanEqual(0).select(1, -1));
  return n.z.lessThan(0).select(upper.yx.abs().oneMinus().mul(signs), upper);
}

// r187 getRoughness clamps a flat standard surface before adding normal
// derivatives. The scalar path has no material attachment or derivatives.
export function receiverRoughness(material: T.Material) {
  if (
    (material as T.MeshBasicMaterial).isMeshBasicMaterial ||
    (material as T.MeshBasicNodeMaterial).isMeshBasicNodeMaterial
  )
    return -1;
  const m = material as Surface;
  const width = Math.min(m.roughness ?? 1, 1);
  return m.isMeshStandardMaterial ? Math.max(0.045, width) : width;
}

export function updatesMaterial(object?: T.Object3D) {
  return !!object && object.onBeforeRender !== T.Object3D.prototype.onBeforeRender;
}

function standardVariants(m: Surface, object?: T.Object3D) {
  if (
    !m.isMeshStandardMaterial ||
    m.fragmentNode ||
    m.contextNode ||
    updatesMaterial(object) ||
    m.onBeforeRender !== T.Material.prototype.onBeforeRender
  )
    return false;
  if (!m.isNodeMaterial) return true;
  const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
  return m.setup === proto.setup && m.setupVariants === proto.setupVariants;
}

// A BRDF multiplies the shadow factor by the light's attenuated colour.
// A normal map or a procedural surface does not change that contract.
// Catchers and custom light or shadow nodes may read the factor on its own.
export function usesShadowMask(material: T.Material, object?: T.Object3D) {
  const m = material as Surface;
  if (m.receivedShadowNode || m.receivedShadowPositionNode) return true;
  const kind = material.constructor;
  if (kind === T.MeshStandardMaterial || kind === T.MeshPhysicalMaterial) return false;
  if (kind !== T.MeshStandardNodeMaterial && kind !== T.MeshPhysicalNodeMaterial) return true;
  if (!standardVariants(m, object) || m.lightsNode || m.outputNode) return true;
  const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
  return m.setupLighting !== proto.setupLighting || m.setupLightingModel !== proto.setupLightingModel;
}

// The zero proof needs only the width and layer contract. Three's
// setupSpecular hook can change F0, but every finite F0 is multiplied by
// (1 - roughness). Replaying a nonzero response needs the full contract.
function standardResponse(m: Surface) {
  if (!m.isNodeMaterial) return true;
  const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
  return (
    m.setupNormal === proto.setupNormal &&
    m.setupSpecular === proto.setupSpecular &&
    m.setupDiffuseColor === proto.setupDiffuseColor &&
    (!m.isMeshPhysicalMaterial || m.setupClearcoatNormal === T.MeshPhysicalNodeMaterial.prototype.setupClearcoatNormal)
  );
}

// This only describes the additional term in the camera's getOutput hook.
// A custom variant may assign a different roughness even on a standard material.
export function zeroReflection(material: T.Material, object?: T.Object3D) {
  const m = material as Surface;
  return unitRoughness(m) && standardVariants(m, object);
}

function unitRoughness(m: Surface) {
  return m.roughness === 1 && !m.roughnessMap && !m.roughnessNode && !m.clearcoat && !m.clearcoatNode;
}

// A scene node takes precedence over the environment texture in Three.
export function untracedEnvironment(scene: T.Scene | null, traced: boolean) {
  return !!scene?.environmentNode?.isNode || (!!scene?.environment && !traced);
}

export function cameraReflection(material: T.Material, untracedEnvironment: boolean) {
  const m = material as Surface;
  return !!m.isMeshStandardMaterial && !m.transparent && !m.envMap && !m.envNode && !untracedEnvironment;
}

// The prepass is another render. Replaying a viewport copy, an application
// update callback or an entire pass can change the scene before the real
// camera draw. Check exposed graph dependencies without executing Fn bodies.
const repeatable = new WeakMap<T.Node, { version: number; revision: number; safe: boolean }>();
function canRepeat(graph: T.Node, revision: number) {
  const known = repeatable.get(graph);
  if (known && known.version === graph.version && known.revision === revision) return known.safe;
  const seen = new Set<T.Node>();
  function visit(n: T.Node): boolean {
    if (n === time || n === deltaTime || n === frameId || seen.has(n)) return true;
    seen.add(n);
    if (
      n.updateBeforeType !== "none" ||
      n.updateAfterType !== "none" ||
      (n.updateType !== "none" && Object.hasOwn(n, "update"))
    )
      return false;
    for (const child of n.getChildren()) if (!visit(child)) return false;
    return true;
  }
  let safe = false;
  try {
    safe = visit(graph);
  } catch {
    return false;
  }
  repeatable.set(graph, { version: graph.version, revision, safe });
  return safe;
}

// Camera reception is independent of how other rays shade this same mesh.
export type ReflectionInput = "none" | "zero" | "scalar" | "surface" | "fallback";

export function reflectionInput(
  material: T.Material,
  untracedEnvironment = false,
  object?: T.Object3D
): ReflectionInput {
  const m = material as Surface;
  if (!cameraReflection(m, untracedEnvironment) || m.fragmentNode) return "none";
  if (m.contextNode && flow(m.contextNode).getOutput) return "none";
  if (!standardVariants(m, object)) return "fallback";
  if (unitRoughness(m)) return "zero";
  if (!standardResponse(m)) return "fallback";
  const mapped =
    m.roughnessMap ||
    m.roughnessNode ||
    m.metalnessMap ||
    m.metalnessNode ||
    (m.metalness !== 0 && (m.map || m.colorNode || m.vertexColors)) ||
    m.normalMap ||
    m.bumpMap ||
    m.normalNode ||
    m.clearcoat ||
    m.clearcoatNode ||
    m.specularIntensityMap ||
    m.specularColorMap ||
    m.specularIntensityNode ||
    m.specularColorNode ||
    m.iorNode;
  if (!mapped) return "scalar";
  return repeatableInputs(m) ? "surface" : "fallback";
}

function repeatableInputs(m: Surface) {
  if (!m.isNodeMaterial) return true;
  for (const slot of m.isMeshPhysicalMaterial ? physicalNodes : nodes) {
    if (m[slot] && !canRepeat(m[slot], m.version)) return false;
  }
  return true;
}

// Albedo is independent of the light list and of reflection eligibility.
// A fully rough dielectric still needs its base color and coverage inputs.
export function supportsAlbedo(material: T.Material, object?: T.Object3D) {
  const kind = material.constructor;
  if (kind !== T.MeshStandardMaterial && kind !== T.MeshPhysicalMaterial &&
      kind !== T.MeshStandardNodeMaterial && kind !== T.MeshPhysicalNodeMaterial) return false;
  const m = material as Surface;
  if (m.transparent || !m.colorWrite || (m.blending !== T.NormalBlending && m.blending !== T.NoBlending) ||
      m.onBeforeCompile !== T.Material.prototype.onBeforeCompile || !standardVariants(m, object) ||
      !standardResponse(m)) return false;
  // The proxy replays the isotropic base and clearcoat only.
  if (m.isMeshPhysicalMaterial && (m.transmission || m.transmissionNode || m.iridescence || m.iridescenceNode ||
      m.sheen || m.sheenNode || m.anisotropy || m.anisotropyNode || m.retroreflectivity || m.retroreflectivityNode ||
      m.diffuseRoughness || m.diffuseRoughnessNode)) return false;
  if (!m.isNodeMaterial) return true;
  const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
  if (!m.lights || m.lightsNode || m.outputNode || m.mrtNode || m.backdropNode || m.backdropAlphaNode ||
      m.vertexNode || m.geometryNode || m.depthNode || m.setupLightingModel !== proto.setupLightingModel ||
      m.setupLighting !== proto.setupLighting || m.setupOutput !== proto.setupOutput ||
      m.setupPosition !== proto.setupPosition || m.setupVertex !== proto.setupVertex) return false;
  for (const slot of ["positionNode", "maskNode", "alphaTestNode", "opacityNode"] as const) {
    if (m[slot] && !canRepeat(m[slot], m.version)) return false;
  }
  return repeatableInputs(m);
}

const packAlbedo = wgslFn<[T.Node<"vec4">, T.Node<"vec4">]>(/* wgsl */ `
fn packMaterialAlbedo(base: vec4f, reflected: vec4f) -> vec2u {
  return vec2u(pack4x8unorm(base), pack4x8unorm(reflected));
}
`);

// Use the directional single-scattering response of the environment BRDF,
// without scene radiance, exposure or AO. The high byte distinguishes a
// valid black surface from an unavailable guide.
export function materialAlbedo(material: T.Material): T.Node<"uvec2"> {
  const m = material as Surface;
  // The public BRDF typings omit the vector width of these RGB results.
  let reflected = EnvironmentBRDF({
    dotNV: normalView.dot(positionViewDirection).saturate(),
    specularColor: specularColorBlended,
    specularF90,
    roughness,
  }) as unknown as T.Node<"vec3">;
  if (m.clearcoat > 0 || m.clearcoatNode) {
    const dotNV = clearcoatNormalView.dot(positionViewDirection).saturate();
    const f0 = vec3(0.04), f90 = float(1);
    const fresnel = F_Schlick({ dotVH: dotNV, f0, f90 }) as unknown as T.Node<"vec3">;
    const coat = EnvironmentBRDF({
      dotNV, specularColor: f0, specularF90: f90, roughness: clearcoatRoughness,
    }) as unknown as T.Node<"vec3">;
    reflected = reflected.mul(fresnel.mul(clearcoat).oneMinus()).add(coat.mul(clearcoat));
  }
  // setupVariants already applied (1 - metalness) to diffuseContribution.
  return packAlbedo(vec4(diffuseContribution, metalness), vec4(reflected, 1)) as T.Node<"uvec2">;
}

function lobes(material: T.Material) {
  const grazing = normalView.dot(positionViewDirection).saturate().oneMinus().pow(5);
  const f0 = specularColorBlended as unknown as T.Node<"vec3">;
  const fresnel = f0.add(f0.oneMinus().mul(grazing));
  const base = fresnel.mul(roughness.oneMinus());
  const m = material as Surface;
  if (!(m.clearcoat > 0 || m.clearcoatNode)) return { base };
  const edge = clearcoatNormalView.dot(positionViewDirection).saturate().oneMinus().pow(5);
  const weight = clearcoat.saturate().mul(edge.mul(0.96).add(0.04));
  return { base: base.mul(weight.oneMinus()), coat: weight.mul(clearcoatRoughness.oneMinus()) };
}

export function reflectionResponse(material: T.Material) {
  const { base, coat } = lobes(material);
  return coat ? base.add(coat) : base;
}

// One incoming radiance estimate is shared by the two layers. Preserve a
// pure lobe exactly. For a mixture use the relative peak response to guide
// its direction and spread. Never use rounded half-floats to prove a zero.
export function reflectionSurface(material: T.Material) {
  const { base, coat } = lobes(material);
  const peak = base.abs().r.max(base.abs().g).max(base.abs().b);
  let n = normalWorld;
  let width: T.Node<"float"> = roughness;
  let zero = roughness.equal(1);
  let strength = peak;
  if (coat) {
    strength = peak.add(coat);
    const fraction = coat.div(strength.max(1e-8));
    const coatNormal = clearcoatNormalView.transformNormalByInverseViewMatrix(cameraViewMatrix);
    n = mix(n, coatNormal, fraction);
    width = mix(roughness, clearcoatRoughness, fraction);
    zero = zero.and(clearcoat.lessThanEqual(0).or(clearcoatRoughness.equal(1)));
  }
  return vec4(packNormal(n), width, zero.select(float(-1), strength.saturate()));
}

const maps = ["map", "roughnessMap", "metalnessMap", "normalMap", "bumpMap"] as const;
const physicalMaps = [
  ...maps,
  "clearcoatMap",
  "clearcoatRoughnessMap",
  "clearcoatNormalMap",
  "specularIntensityMap",
  "specularColorMap",
] as const;
const nodes = ["colorNode", "roughnessNode", "metalnessNode", "normalNode"] as const;
const physicalNodes = [
  ...nodes,
  "clearcoatNode",
  "clearcoatRoughnessNode",
  "clearcoatNormalNode",
  "specularColorNode",
  "specularIntensityNode",
  "iorNode",
] as const;

// The proxy only binds maps needed by the reflection guide. Sampling
// exclusions (for example a map shared with emission) belong to the source.
const sources = new WeakMap<T.Material, T.Material>();
export function receiverSource(material: T.Material) {
  return sources.get(material) ?? material;
}

export function createReceiver(source: T.Material) {
  const proxy = (source as Surface).isMeshPhysicalMaterial
    ? new T.MeshPhysicalNodeMaterial()
    : new T.MeshStandardNodeMaterial();
  sources.set(proxy, source);
  return proxy;
}

// MaterialNode selects texture branches from the actual builder material.
// Bind the relevant slots on a local, unlit material, keeping the original
// texture objects, UV transforms and uniform nodes live across frames.
export function syncReceiver(target: T.MeshStandardNodeMaterial, source: T.Material, cutout: boolean, albedo = false) {
  const m = source as Surface,
    proxy = target as Surface;
  // At zero metalness the base colour drops out of specularColorBlended.
  // Coverage and arbitrary node graphs may still read it, including its alpha.
  // Retain bound attributes when animated metalness crosses zero again.
  const color = !!(
    albedo ||
    cutout ||
    m.isNodeMaterial ||
    m.metalness !== 0 ||
    proxy.map ||
    proxy.metalnessMap ||
    proxy.vertexColors
  );
  const vertexColors = color && m.vertexColors;
  let changed = proxy.vertexColors !== vertexColors || proxy.normalMapType !== m.normalMapType;
  proxy.color = m.color;
  proxy.vertexColors = vertexColors;
  proxy.roughness = m.roughness;
  proxy.metalness = m.metalness;
  proxy.normalScale = m.normalScale;
  proxy.bumpScale = m.bumpScale;
  proxy.normalMapType = m.normalMapType;
  const mapList = m.isMeshPhysicalMaterial ? physicalMaps : maps;
  for (let i = 0; i < mapList.length; i++) {
    const slot = mapList[i];
    const map = !color && (slot === "map" || slot === "metalnessMap") ? null : m[slot];
    if (proxy[slot] !== map) {
      proxy[slot] = map;
      changed = true;
    }
  }
  if (m.isNodeMaterial) {
    const nodeList = m.isMeshPhysicalMaterial ? physicalNodes : nodes;
    for (let i = 0; i < nodeList.length; i++) {
      const slot = nodeList[i];
      const raw = m[slot];
      const graph = raw ? sourceGraph(source, raw) : null;
      if (proxy[slot] !== graph) {
        Object.assign(proxy, { [slot]: graph });
        changed = true;
      }
    }
  }
  if (m.isMeshPhysicalMaterial) {
    proxy.clearcoat = m.clearcoat;
    proxy.clearcoatRoughness = m.clearcoatRoughness;
    proxy.clearcoatNormalScale = m.clearcoatNormalScale;
    proxy.ior = m.ior;
    proxy.specularColor = m.specularColor;
    proxy.specularIntensity = m.specularIntensity;
  }
  if (changed) proxy.needsUpdate = true;
}
