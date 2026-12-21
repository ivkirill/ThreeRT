// Convert Three's WebGPU projection to the same reverse infinite depth
// and current-to-previous, unjittered pixel motion as the live renderer.
struct Params {
  depth: vec4f, // standard projection z coefficients, reserved, has reflection hits
}
struct Movement { x: vec4f, y: vec4f, z: vec4f, info: vec4f }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var hdr: texture_2d<f32>;
@group(0) @binding(2) var depth: texture_depth_2d;
@group(0) @binding(3) var velocity: texture_2d<f32>;
@group(0) @binding(4) var normalId: texture_2d<f32>;
@group(0) @binding(5) var<storage,read> movements: array<Movement>;
@group(0) @binding(6) var mirror: texture_2d<f32>;

@vertex fn triangle(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}

struct Signals {
  @location(0) color: vec4f,
  @location(1) depth: f32,
  @location(2) motion: vec2f,
  @location(3) reactive: f32,
}

fn signals(q: vec2u) -> Signals {
  let c = clamp(textureLoad(hdr,q,0).rgb,vec3f(0),vec3f(65504));
  let z = textureLoad(depth,q,0);
  let reversed = select(0.0, saturate(0.01 * (z + params.depth.x) / params.depth.y), z < 1.0);
  let v = textureLoad(velocity,q,0);
  return Signals(vec4f(c,1), reversed, v.xy, select(0.0,1.0,v.z <= 1.0));
}

@fragment fn upscale(@builtin(position) p: vec4f) -> Signals {
  return signals(vec2u(p.xy));
}

fn info(q: vec2u) -> vec4f {
  let packed = textureLoad(normalId,q,0);
  return movements[u32(packed.z) + 2048u * u32(packed.w)].info;
}

struct Joint {
  @location(0) color: vec4f,
  @location(1) depth: f32,
  @location(2) motion: vec2f,
  @location(3) reactive: f32,
  @location(4) overlay: vec4f,
  @location(5) bypass: f32,
}

@fragment fn joint(@builtin(position) p: vec4f) -> Joint {
  let q = vec2u(p.xy);
  let s = signals(q);
  let overlay = select(0.0,1.0,s.depth == 0.0 || info(q).y < 0.0);
  return Joint(vec4f(s.color.rgb * (1.0-overlay),1), s.depth, s.motion, s.reactive, s.color * overlay, overlay);
}

struct Guides {
  @location(0) diffuse: vec4f,
  @location(1) specular: vec4f,
  @location(2) normal: vec4f,
  @location(3) roughness: f32,
  @location(4) hit: f32,
}

@fragment fn guides(@builtin(position) p: vec4f) -> Guides {
  let q = vec2u(p.xy);
  let m = info(q);
  // Motion rows tag materials that cannot reuse camera color as -1 - rgb.
  // Their albedo is still valid for the denoiser.
  let color = select(m.z, -1.0 - m.z, m.z < 0.0);
  let rgb = unpack4x8unorm(u32(color)).rgb;
  let xy = textureLoad(normalId,q,0).xy;
  let z = 1.0 - abs(xy.x) - abs(xy.y);
  let n = normalize(vec3f(xy + select(vec2f(-1),vec2f(1),xy >= vec2f(0))*min(z,0.0), z));
  let spec = mix(vec3f(0.04), rgb, saturate(m.w));
  let hit = clamp(textureLoad(mirror,q,0).a * params.depth.w,0.0,65504.0);
  return Guides(vec4f(rgb*(1.0-m.w),1),vec4f(spec,1),vec4f(n,1),saturate(m.y),hit);
}
