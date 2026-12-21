import * as T from "three/webgpu";
import {
  clearcoatNormalView, clearcoatRoughness, normalView, positionViewDirection,
  renderGroup, roughness, uniform, vec3, wgslFn,
} from "three/tsl";
import { sourceRadius } from "./hybrid-lights.ts";
import type { Builder } from "./three-compat.ts";

type Direct = Parameters<T.LightsNode["setupDirectLight"]>[2];
type Reflected = Parameters<T.LightingModel["direct"]>[0]["reflectedLight"];

function localSource(light: T.Light | null): light is T.PointLight | T.SpotLight {
  return light?.constructor === T.PointLight || light?.constructor === T.SpotLight;
}

// Average the isotropic GGX distribution over a disk in projected half-vector
// space. Return the ratio to the point-light distribution so the original
// Fresnel, visibility, attenuation and diffuse terms stay intact. Both the
// camera and secondary shaders evaluate the same integral.
export const diskWGSL = /* wgsl */ `
fn diskSpecularWeight(alpha: f32, nh: f32, vh: f32, nv: f32, distance2: f32, radius: f32) -> f32 {
  if (radius <= 0.0 || alpha >= 1.0) { return 1.0; }
  let a = max(1e-8, alpha * alpha);
  // Tangent axes of the projected emitter, parallel and perpendicular
  // to the incidence plane. At grazing angles their ratio approaches V.H.
  let r2 = radius * radius;
  let axes = (1.0 - a) * r2 / max(r2 + 4.0 * distance2 * vec2f(1.0, vh*vh), vec2f(1e-12));
  let radial = (1.0 - a) * (1.0 - nh * nh);
  let parallel = nv - nh * vh;
  let x = min(radial, (1.0 - a) * parallel * parallel / max(1.0 - vh*vh, 1e-7));
  let offset = vec2f(x, radial - x);

  // The projected GGX integral reduces to a positive root k of
  // a/k + sum(offset / (k + axes)) = 1. Start with the circular
  // solution matching the footprint at k=a, exact on either axis.
  let weights = offset * (a + axes.yx);
  let b = dot(weights, axes) / max(weights.x + weights.y, 1e-30);
  let d = a + radial;
  let h = d - b;
  let root = sqrt(h*h + 4.0*a*b);
  var k = 0.5 * (h + root);
  if (h < 0.0) { k = 2.0*a*b / (root - h); }

  // One bounded Halley step on k - a - sum(offset * k / (k + axes)).
  let inv = 1.0 / (k + axes);
  let g = k * (1.0 - dot(offset, inv)) - a;
  let slope = offset * axes * inv * inv;
  let dg = 1.0 - slope.x - slope.y;
  k = clamp(k - g*dg / max(dg*dg - g*dot(slope,inv), 1e-16), a, d);

  let widths = k + axes;
  let ratio = k / widths;
  return d*d / (sqrt(widths.x * widths.y) * (a + dot(offset,ratio*ratio)));
}
`;
type Scalar = T.Node<"float">;
const diskWeight = wgslFn(diskWGSL) as unknown as
  (alpha: Scalar, nh: Scalar, vh: Scalar, nv: Scalar, distance2: Scalar, radius: Scalar) => Scalar;

class DiskLights extends T.LightsNode {
  fallback = 0;

  override setupDirectLight(builder: T.NodeBuilder, node: T.Node, data: Direct) {
    const { lightingModel, reflectedLight } = builder.context as {
      lightingModel: T.PhysicalLightingModel;
      reflectedLight: Reflected;
    };
    if (!(node instanceof T.AnalyticLightNode) || !localSource(node.light) ||
        lightingModel.constructor !== T.PhysicalLightingModel || lightingModel.anisotropy || lightingModel.retroreflection) {
      return super.setupDirectLight(builder, node, data);
    }

    const light = node.light;
    const radius = uniform(0).setGroup(renderGroup).onRenderUpdate(() => sourceRadius(light, this.fallback));
    const vector = node.getLightVector(builder) as T.Node<"vec3">;
    const half = (data.lightDirection as T.Node<"vec3">).add(positionViewDirection).normalize();
    const weight = (width: Scalar, n: T.Node<"vec3">) => diskWeight(
      width.pow2(), n.dot(half).saturate(), positionViewDirection.dot(half).saturate(),
      n.dot(positionViewDirection), vector.dot(vector), radius);

    // Capture only this source's two specular contributions. Keep shared
    // accumulators on the original model and avoid mutating its light list.
    const coat = lightingModel.clearcoatSpecularDirect as T.Node<"vec3"> | null;
    const model: T.PhysicalLightingModel = coat ? Object.create(lightingModel) : lightingModel;
    const coatTerm = coat ? vec3(0).toVar() : null;
    if (coatTerm) model.clearcoatSpecularDirect = coatTerm;
    const directSpecular = vec3(0).toVar();
    model.direct({ ...data, lightNode: node, reflectedLight: { ...reflectedLight, directSpecular } }, builder);
    (reflectedLight.directSpecular as T.Node<"vec3">).addAssign(directSpecular.mul(weight(roughness, normalView)));
    if (coat && coatTerm) coat.addAssign(coatTerm.mul(weight(clearcoatRoughness, clearcoatNormalView)));
  }
}

// A diagnostic view for the camera pass. Zero the standard direct
// accumulators after all sources (including area lights) have contributed,
// before indirect light and the layered BRDF are composed. Secondary
// lighting and the application's light list are independent of this view.
class HideDirectSpecular extends T.LightsNode {
  override setupLights(builder: T.NodeBuilder, nodes: Parameters<T.LightsNode["setupLights"]>[1]) {
    super.setupLights(builder, nodes);
    const { lightingModel, reflectedLight } = builder.context as {
      lightingModel: T.PhysicalLightingModel;
      reflectedLight: Reflected;
    };
    if (lightingModel.constructor !== T.PhysicalLightingModel) return;
    (reflectedLight.directSpecular as T.Node<"vec3">).assign(vec3(0));
    (lightingModel.clearcoatSpecularDirect as T.Node<"vec3"> | null)?.assign(vec3(0));
    (lightingModel.sheenSpecularDirect as T.Node<"vec3"> | null)?.assign(vec3(0));
  }
}

export function setupDirectLights(builder: Builder, fallback: number, visible: boolean) {
  const b = builder as Builder & { lightsNode?: T.LightsNode };
  const lights = b.lightsNode;
  const m = builder.material as T.MeshPhysicalNodeMaterial & T.MeshPhysicalMaterial;
  if (!m.isMeshStandardMaterial || m.lightsNode || lights?.constructor !== T.LightsNode) return;
  const proto = m.isMeshPhysicalMaterial ? T.MeshPhysicalNodeMaterial.prototype : T.MeshStandardNodeMaterial.prototype;
  if (m.isNodeMaterial && (m.setupLighting !== proto.setupLighting || m.setupLightingModel !== proto.setupLightingModel))
    return;
  const list = lights.getLights();
  if (!visible) {
    b.lightsNode = new HideDirectSpecular().setLights(list);
    return;
  }
  if (!list.some(localSource)) return;
  const local = new DiskLights();
  local.fallback = fallback;
  b.lightsNode = local.setLights(list);
}
