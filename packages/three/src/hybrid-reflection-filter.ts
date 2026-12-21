// The auxiliary history follows the radiance sample, not necessarily the
// receiver. Pack a log mean, standard deviation, age and last acceptance in
// one word. The signed HDR signal itself stays in the original FP16 texture.
export const reflectionStateBinding = 91;

export const reflectionMoments = /* wgsl */ `
struct ReflectionMoments {
  mean: f32,
  variance: f32,
  age: f32,
  confidence: f32,
}

fn unpackMoments(bits: u32) -> ReflectionMoments {
  let sigma = f32((bits >> 11u) & 1023u) * (11.0/1023.0);
  return ReflectionMoments(f32(bits & 2047u) * (22.0/2047.0), sigma*sigma,
    f32((bits >> 21u) & 63u), f32(bits >> 27u) / 31.0);
}

fn packMoments(m: ReflectionMoments) -> u32 {
  return u32(round(saturate(m.mean/22.0)*2047.0)) |
    (u32(round(saturate(sqrt(max(0.0,m.variance))/11.0)*1023.0)) << 11u) |
    (u32(m.age) << 21u) | (u32(round(saturate(m.confidence)*31.0)) << 27u);
}
`;

export const reflectionWeights = /* wgsl */ `
fn reflectionBaseWeight(count: f32, reconstructed: bool, stable: f32, supported: f32, limit: f32) -> f32 {
  // Neither a still camera nor a good match makes a newly visible sample warm.
  let extra = select(0.0,0.5,reconstructed)*max(stable,supported)*smoothstep(4.0,10.0,count);
  return min(limit,1.0-(1.0-extra)/max(count,1.0));
}
`;

export const reflectionTemporal = /* wgsl */ `
${reflectionMoments}
${reflectionWeights}
@group(0) @binding(${reflectionStateBinding}) var oldMoments: texture_2d<u32>;
@group(0) @binding(${reflectionStateBinding+1}) var newMoments: texture_storage_2d<r32uint,write>;

struct ReflectionHistory {
  color: vec4f,
  moments: ReflectionMoments,
  pixel: vec2i,
  weight: f32,
  confidence: f32,
}

fn reflectionEnergy(rgb: vec3f) -> f32 {
  // A 1/64 floor preserves relative differences in dim linear lighting.
  // log2(1 + 64 * maxFiniteFP16) fits in 22 stops.
  return log2(1.0 + 64.0*dot(abs(rgb),vec3f(0.2126,0.7152,0.0722)));
}

// A lobe mixes several distances. A single hit/miss transition is a
// disocclusion on a mirror, but the expected sampling noise on a rough wall.
fn hitConfidence(hit: f32, old: f32, rough: f32) -> f32 {
  // Treat hit distances as geometric evidence only while the lobe is
  // narrow enough to track a single feature across the pixel footprint.
  let broad = smoothstep(MIRROR_WIDTH,0.13,rough);
  let gap = abs(hit-old)/max(0.01,max(hit,old));
  return mix(1.0-smoothstep(0.08,0.28,gap),1.0,broad);
}

// The signal may include negative environment corrections. Use relative
// distance so a bright emitter doesn't swamp every other comparison.
fn reflectionMismatch(a: vec3f, b: vec3f) -> f32 {
  return length(a-b)/(0.03+length(a)+length(b));
}

fn reflectionSample(p: vec2i, q: vec2i, mirror: vec4f, rough: f32, age: f32, motion: vec2f) -> ReflectionHistory {
  var history: ReflectionHistory;
  history.pixel = q;
  if (mirror.z <= 0.0 || mirror.w <= 0.0 || rough < 0.0 || age < 2.0) { return history; }
  let size = textureDimensions(specularIn);
  let reconstructed = any(p != gridPixel(p/reflectionStride,size,reflectionStride));
  let current = textureLoad(specularIn,p,0);
  let hit = current.w;
  let speed = length(motion);
  let coord = vec2f(p)+motion+params.jitter.xy-params.jitter.zw;
  let surface = previousReflection(coord,q,textureLoad(previousSpecular,q,0));
  let receiver = unpackMoments(textureLoad(oldMoments,q,0).x);
  let valid = hitConfidence(hit,surface.w,rough)*step(1.0,receiver.age);
  var confidence = valid;
  history.color = surface;
  history.moments = receiver;
  let delta = length(mirror.xy-vec2f(q));
  if (delta > 0.01) {
    // mirrorHistory validated the virtual point against the old receiver,
    // normal, hit distance and material. Blend radiance, never coordinates.
    let k = vec2i(floor(mirror.xy+0.5));
    let image = previousReflection(mirror.xy,k,textureLoad(previousSpecular,k,0));
    let other = unpackMoments(textureLoad(oldMoments,k,0).x);
    let support = hitConfidence(hit,image.w,rough)*step(1.0,other.age);
    // A bright reflected feature and the receiver rarely have the same
    // velocity. Compare both validated estimates to the local footprint.
    var local = current.rgb;
    for (var i = 0; i < 4; i++) {
      let d = array<vec2i,4>(vec2i(1,0),vec2i(-1,0),vec2i(0,1),vec2i(0,-1))[i];
      local += textureLoad(specularIn,clamp(p+d,vec2i(0),vec2i(size)-1),0).rgb;
    }
    let gapToSurface = reflectionMismatch(local*0.2,surface.rgb);
    let gapToImage = reflectionMismatch(local*0.2,image.rgb);
    let disagreement = gapToSurface-gapToImage;
    let geometric = 1.0-smoothstep(MIRROR_WIDTH,0.20,rough);
    let preference = mix(geometric,step(0.0,disagreement),smoothstep(0.05,0.4,abs(disagreement)));
    let a = valid*select(1.0-preference,1.0,support == 0.0);
    let b = support*select(preference,1.0,valid == 0.0);
    confidence = a+b;
    let t = b/max(confidence,1e-6);
    history.color = mix(surface,image,t);
    if (t >= 0.5) { history.pixel = k; history.moments = other; }
    let gap = receiver.mean-other.mean;
    history.moments.mean = mix(receiver.mean,other.mean,t);
    history.moments.variance = mix(receiver.variance,other.variance,t)+t*(1.0-t)*gap*gap;
  }
  // Rebuild trust after disocclusion even if the surface has been visible
  // for many frames. Keep the existing subpixel allowance for a warm grid.
  let count = min(age,history.moments.age+1.0);
  let stable = 1.0-smoothstep(0.2,5.0,speed);
  // Interpolated pixels contain fewer independent observations. A
  // validated moving receiver can still borrow its previous footprint.
  let agreement = 1.0-smoothstep(0.08,0.55,reflectionMismatch(current.rgb,history.color.rgb));
  // A validated hit can still have a newly animated material. Attenuate
  // both the displayed signal and the moments that feed the next frame.
  confidence *= mirror.w;
  let supported = agreement*smoothstep(1.0,4.0,count)*confidence;
  history.confidence = confidence;
  let noise = smoothstep(0.04,0.35,sqrt(history.moments.variance));
  let allowance = smoothstep(MIRROR_WIDTH,0.18,rough)*stable*noise*smoothstep(3.0,8.0,count);
  let limit = mix(mirror.z,0.96,supported);
  let base = reflectionBaseWeight(count,reconstructed,stable,supported,limit);
  // Limit the extension to one additional history window. For a short
  // user-selected history, keep convergence fast even with noisy input.
  let ceiling = min(0.98,1.0-0.25/count);
  history.weight = confidence*mix(base,max(base,ceiling),allowance);
  return history;
}

// Estimate uncertainty in stops, attenuated near black. A history lost
// to a moving lobe may be cold while the receiver is still warm.
fn reflectionRisk(m: ReflectionMoments) -> f32 {
  let visible = smoothstep(0.0,2.0,m.mean);
  let noise = smoothstep(0.15,1.0,sqrt(m.variance));
  return visible*max(noise,1.0-m.confidence);
}

fn updateReflection(p: vec2i, h: ReflectionHistory, age: f32, acceptance: f32, rough: f32) -> ReflectionMoments {
  // Resolve clears all four channels for unlit objects as well as sky.
  // Zero roughness alone also occurs on valid custom mirrors.
  if (rough < 0.0 || (rough == 0.0 && (textureLoad(depth,p,0) >= 1.0 || receiver(p).w < 0.0))) {
    textureStore(newMoments,p,vec4u(0));
    return ReflectionMoments();
  }
  let energy = reflectionEnergy(textureLoad(specularIn,p,0).rgb);
  let confidence = h.confidence*acceptance;
  // Keep a slower energy reference for display stabilization. Never
  // accumulate through rejection or extend the configured history limit.
  let inertia = confidence*(1.0-1.0/max(1.0,min(age,h.moments.age+1.0)));
  let weight = max(h.weight*acceptance,inertia);
  let diff = energy-h.moments.mean;
  // Weighted central second moment. The between-means term keeps changes
  // visible without subtracting nearly equal squares in bright highlights.
  let variance = weight*(h.moments.variance+(1.0-weight)*diff*diff);
  let count = min(age,1.0+round(h.moments.age*confidence));
  let m = ReflectionMoments(mix(energy,h.moments.mean,weight),variance,count,confidence);
  textureStore(newMoments,p,vec4u(packMoments(m)));
  return m;
}
`;

// Filter only the displayed estimate. The input is the temporal result
// copied into history before this dispatch, so the footprint cannot grow
// through feedback. The guide and moments now refer to the current frame.
export const reflectionSpatial = (guide: boolean) => /* wgsl */ `
// Limit the log-luminance excursion of a noisy display estimate. Scale
// all signed channels together, and never turn a miss into a reflection.
fn stabilizeReflection(value: vec3f, state: ReflectionMoments, strength: f32, neighborhood: vec3f) -> vec3f {
  let energy = reflectionEnergy(value);
  let sigma = sqrt(state.variance);
  let mean = neighborhood.x / neighborhood.z;
  let spread = sqrt(max(neighborhood.y / neighborhood.z - mean*mean,0.0));
  let radius = max(0.08,1.5*spread);
  let reference = clamp(state.mean,mean-radius,mean+radius);
  let delta = clamp(reference-energy,-0.5,0.5);
  let support = smoothstep(1.0,4.0,state.age)*state.confidence;
  let inlier = 1.0-smoothstep(1.5,3.0,abs(energy-state.mean)/max(sigma,0.05));
  let gain = exp2(delta*support*inlier*strength);
  return value*gain;
}

@compute @workgroup_size(8,8)
fn filterReflections(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(previousSpecular);
  if (any(gid.xy >= size)) { return; }
  let p = vec2i(gid.xy);
  let center = textureLoad(previousSpecular,p,0);
  let rough = textureLoad(diffuseIn,p,0).a;
  let state = unpackMoments(textureLoad(oldMoments,p,0).x);
  let broad = smoothstep(MIRROR_WIDTH,0.16,rough);
  let cold = 1.0-smoothstep(1.0,5.0,state.age);
  let noise = smoothstep(0.035,0.35,sqrt(state.variance));
  let strength = broad*max(cold,noise*(1.0-0.20*state.confidence));
  let repair = cold*broad;
  if (strength < 0.02 || state.age == 0.0 || (center.w <= 0.0 && rough < 0.2)) {
    textureStore(specularOut,p,center);
    return;
  }

  let surface = textureLoad(oldGuide,p,0);
  let face = decodeOct(unpack2x16snorm(surface.y));
  let pos = unproject(p,size,bitcast<f32>(surface.x));
  let tolerance = max(1e-5,abs(pos.w)*length(params.worldFromClip[1].xyz)/f32(size.y));
  var sum = vec3f(0);
  var total = 0.0;
  var neighborhood = vec3f(0);
  var peak = 0.0;
  // The initial resolve has already averaged adjacent ray cells. Sample
  // across a cell for high-variance rough lobes, within it for glossy ones.
  // Keep the tap positions stable as estimated variance fluctuates.
  let span = 1+i32(round(smoothstep(0.12,0.45,rough)*f32(reflectionStride)));
  // On a cold half-rate footprint several adjacent pixels can share
  // a single ray. Reach the next cell only until the history recovers.
  let taps = select(select(4,8,strength > 0.35),12,repair > 0.20 && reflectionStride == 2);
  for (var i = 0; i < taps; i++) {
    let d = array<vec2i,12>(vec2i(-1,0),vec2i(1,0),vec2i(0,-1),vec2i(0,1),
      vec2i(-1,1),vec2i(1,1),vec2i(-1,-1),vec2i(1,-1),
      vec2i(-2,0),vec2i(2,0),vec2i(0,-2),vec2i(0,2))[i];
    let q = p+d*span;
    if (any(q < vec2i(0)) || any(q >= vec2i(size))) { continue; }
    let other = textureLoad(oldGuide,q,0);
    if (surface.z != other.z${guide ? " || !sameReflection(surface.w,other.w)" : ""}) { continue; }
    let n = decodeOct(unpack2x16snorm(other.y));
    let delta = unproject(q,size,bitcast<f32>(other.x)).xyz-pos.xyz;
    if (dot(n,face) < 0.975 || max(abs(dot(n,delta)),abs(dot(face,delta))) > tolerance) { continue; }
    let c = textureLoad(previousSpecular,q,0);
    let gap = abs(rough-textureLoad(diffuseIn,q,0).a);
    // A broad lobe often alternates between hits and misses. A binary
    // gate here makes the whole filter shimmer. Preserve a true depth
    // boundary when both taps hit and fade in miss support with width.
    let bothHit = min(center.w,c.w) > 0.0;
    let hitGap = select(0.0,abs(center.w-c.w)/max(0.01,max(center.w,c.w)),bothHit);
    if (gap > 0.08 || hitGap > 0.3) { continue; }
    let support = select(smoothstep(0.20,0.34,rough),1.0,bothHit);
    // Estimate the local range without the centre, so that a single
    // sparkling texel cannot validate itself. Only count compatible hits.
    if (bothHit) {
      let energy = reflectionEnergy(c.rgb);
      neighborhood += vec3f(energy,energy*energy,1.0);
      peak = max(peak,energy);
    }
    // Measure chromatic contrast in the signed signal. Never clamp away
    // negative corrections to the environment, or smooth away a hard edge.
    let contrast = length(center.rgb-c.rgb)/(0.03+length(center.rgb)+length(c.rgb));
    let range = 1.0-smoothstep(0.10,0.40+0.35*noise+0.25*repair,contrast);
    let kernel = select(select(0.60,0.30*smoothstep(0.2,0.6,strength),i >= 4),0.24*repair,i >= 8);
    let w = strength*support*range*kernel*exp2(-250.0*gap*gap-32.0*hitGap*hitGap);
    total += w;
    sum += c.rgb*w;
  }
  var value = (sum + center.rgb) / (total+1.0);
  if (neighborhood.z >= 3.0) {
    // Limit isolated flashes only in unstable glossy footprints. Retain
    // the centre's hue and never invent light when the neighbours miss.
    let excursion = clamp(reflectionEnergy(value)-peak-0.5,0.0,1.5);
    value *= exp2(-excursion*strength);
    value = stabilizeReflection(value,state,broad*noise,neighborhood);
  }
  textureStore(specularOut,p,vec4f(value,center.w));
}
`;
