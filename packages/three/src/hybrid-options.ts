/// <reference types="@webgpu/types" />
import type { Upscaler } from "./hybrid-reconstruction.ts";
import { qualityProfiles, type RayTracingQuality } from "./hybrid-quality.ts";
import type { PipelineSource } from "./hybrid-pipelines.ts";
import { hybridSettingError, hybridSettingKeys } from "./hybrid-settings.ts";
import type { ReflectionMode } from "./hybrid-reflections.ts";
import type { RaySampling } from "./hybrid-sampling.ts";

export interface HybridOptions {
  /** Reuse native render bundles for rigid opaque G-buffer draws when supported. */
  retainedPrepass?: boolean;
  /** Opt in to preparing hidden and offscreen node materials on first use of a view. */
  prewarm?: boolean;
  /** Amortized milliseconds per view for staging off-camera deformation
   * node builds. Defaults to 2 with prewarm enabled, otherwise 0. */
  materialWarmupMs?: number;
  /** Keep rendering during background compilation. Compatible surfaces
   * can still be traced. Explicit compileAsync waits for the full view. */
  backgroundCompile?: boolean;
  /** Trace shadows and AO separately from indirect light. By default this
   * applies when custom coverage and separate surface programs coexist. */
  splitVisibility?: boolean;
  /** Group secondary hits by material before shading. Automatically selected
   * for diverse, texture-heavy programs with mixed coverage. */
  materialBinning?: boolean;
  /** Total scratch budget in MiB per pass, including instance transforms.
   * Defaults to 64. Smaller budgets split the work or select inline tracing. */
  materialBinBudgetMiB?: number;
  /** Include depth-tested world effects or only those marked with threeRTEffect. */
  effects?: "marked" | "world";
  /** Collect a JSON-compatible report for the last main view. Off by default. */
  diagnostics?: boolean;
  /** Replace main-view surface colors with the coverage legend. Implies diagnostics. */
  debugView?: "coverage";
  /** Trace shadows for directional, point and spot lights with castShadow enabled. */
  shadows?: boolean;
  /** Primary shadow budget from 1 to 11, prioritized by view and influence. The default
   * three use the temporal visibility mask. Extra lights use spatially
   * filtered RGB layers, allocated only when those lights are present. */
  maxShadowLights?: number;
  /** Default disk size. Local lights can override the world-space radius with userData.radius.
   * Distant lights use the tangent of the angular radius unless userData.angularDiameter gives the full angle in degrees. */
  lightRadius?: number;
  /** Integrate local source size into isotropic base and clearcoat highlights. */
  finiteLightSpecular?: boolean;
  shadowSamples?: number;
  /** Fixed preserves existing output. Sobol uses both sequence dimensions.
   * Adaptive uses temporal feedback within each configured sample ceiling. */
  raySampling?: RaySampling;
  /** Reuse world-space diffuse irradiance with the built-in temporal filter.
   * Stable receivers can use fewer diffuse samples, even with a fixed sequence. */
  radianceCache?: boolean;
  /** Diagnostic atomics, read explicitly using readSamplingCounters(). */
  samplingCounters?: boolean;
  /** World-space occlusion radius. Zero disables AO. */
  aoRadius?: number;
  aoSamples?: number;
  aoStrength?: number;
  /** Temporal adds per-instance motion, disocclusion rejection and history clamping. */
  denoiser?: "off" | "spatial" | "temporal" | "auto" | "oidn" | "dlss-rr" | "metalfx-denoised";
  /** Reconstruct the HDR frame before post processing. Explicit OIDN is offline only. */
  upscaler?: Upscaler;
  /** Render resolution relative to display when using a reconstruction method. */
  renderScale?: number;
  /** Optional internal pixel budget. Applies before the effect-specific ray grids. */
  maxRenderPixels?: number;
  /** Enable feedback from GPU timestamps. renderScale is the upper limit. */
  targetFps?: number;
  /** Cap for temporal accumulation, 2 to 32 frames. */
  historyLength?: number;
  /** Trace at full or half the primary view dimensions.
   * Half resolution always uses the depth/normal-aware resolve. */
  rayScale?: 1 | 0.5;
  /** Overrides relative to the primary view. Shadows and AO share one visibility mask. */
  shadowRayScale?: 1 | 0.5;
  diffuseRayScale?: 1 | 0.5;
  reflectionRayScale?: 1 | 0.5;
  /** Re-trace missing half-resolution receivers using a GPU work list. */
  coverageRepair?: boolean;
  /** Diffuse samples per receiver. Defaults to zero in the low-level pass. */
  diffuseSamples?: number;
  /** Start diffuse paths with cosine sampling and trace sky visibility.
   * Later segments can sample diffuse or GGX at a standard surface.
   * With reflection samples, sky misses also supply the specular
   * lobe and the quality preset omits redundant AO unless explicitly enabled.
   * Omit for the default additive single-hit estimate over PMREM. */
  diffuseBounces?: 1 | 2 | 3 | 4;
  /** Reuse recent diffuse irradiance at compatible world-space surfaces.
   * Defaults to on for temporal, multi-bounce diffuse paths. */
  irradianceProbes?: boolean;
  reflectionSamples?: number;
  /** Use per-pixel material inputs for reflection rays when available.
   * Set false to use geometric normals and scalar roughness without the extra attachment. */
  reflectionGuide?: boolean;
  /** Sample standard normal and roughness maps at the display footprint during temporal upscaling. */
  specularAA?: boolean;
  /** Track reflection history separately in the temporal lighting filter. */
  reflectionDenoising?: boolean;
  /** First specular segment. Both reuse paths fall back to hardware. */
  reflectionMode?: ReflectionMode;
  /** Enable diagnostic GPU atomics. Call readReflectionCounters() explicitly. */
  reflectionCounters?: boolean;
  /** Segment limit for reflection rays. When both bounce limits exceed one,
   * a reflected surface can sample indirect light within both budgets.
   * Clear sheets and refraction crossings have independent limits. */
  reflectionBounces?: 1 | 2 | 3 | 4;
  /** Ordered transparent surfaces per path, 1 to 16. Defaults to four in a standalone pass. */
  maxTransparentLayers?: number;
  /** Refraction or internal reflection events per path, 1 to 16. */
  maxTransmissionCrossings?: number;
  /** Minimum surface offset in world units. Primary receivers also
   * account for raster depth precision. Set to zero to disable both. */
  normalBias?: number;
  /** Directional light visibility range. Also sets the legacy bounce limit unless overridden. */
  shadowDistance?: number;
  /** Maximum length of one reflected or indirect ray. With no explicit
   * distance, cover at least the finite far plane of the active camera. */
  secondaryDistance?: number;
}

export type RasterReason =
  | "disabled"
  | "ray-query-unavailable"
  | "native-library"
  | "multiple-render-targets"
  | "depth-mode"
  | "override-material"
  | "drawing-pipeline"
  | "scissor"
  | "render-hook"
  | "target"
  | "viewport"
  | "camera"
  | "no-geometry"
  | "no-effects"
  | "storage-limit"
  | "shadow-layers"
  | "pipeline-compiling"
  | "pipeline-error";

export interface HybridStats {
  /** How the visibility compute pipelines for this draw were obtained. */
  pipelineSource: PipelineSource | null;
  /** Separate direct and indirect phases, excluding subpasses within each. */
  visibilityPasses: 0 | 1 | 2;
  materialBinning: boolean;
  materialBinningReason: "inline" | "reflection-mode" | "counters" | "radiance-cache" | "media" | "coverage-repair" | "thin-reflections" | "dispersion" | "limits" | "budget" | null;
  materialBinTiles: number;
  materialBinBytes: number;
  active: boolean;
  /** Why the whole view used the regular draw. Partial material or mesh
   * coverage and reconstruction provider fallback have separate counters. */
  rasterReason: RasterReason | null;
  bounce: boolean;
  /** Diffuse ray segment limit. Zero when no diffuse rays are scheduled. */
  diffuseBounces: number;
  /** Scene environment visibility is part of the diffuse path estimate. */
  tracedSky: boolean;
  raySampling: RaySampling | null;
  /** True when the draw uses the world-space cache, including training on cold frames. */
  radianceCache: boolean;
  radianceCacheReason: "no-diffuse" | "temporal-required" | "native-library" | "storage-limit" | null;
  reflectionMode: ReflectionMode | null;
  /** Per-pixel camera material inputs in the existing normal prepass. */
  reflectionGuide: boolean;
  /** Packed diffuse and directional specular albedo at the negotiated input size. */
  materialGuideBytes: number;
  materialGuideReason: "attachment-limit" | "no-material" | null;
  specularAA: boolean;
  /** GPU bytes for the two packed reflection histories at render resolution. */
  reflectionDenoisingBytes: number;
  reflectionGuideReason: "attachment-limit" | "texture-limit" | null;
  /** A validated previous color view is available. Per-hit validation still applies. */
  reflectionHistory: boolean;
  /** Only populated for a requested color shortcut. The hardware path remains available. */
  reflectionHistoryReason: "medium" | "previous-medium" | "history-reset" | "missing-color" | null;
  lights: number;
  instances: number;
  skippedMeshes: number;
  /** Meshes visible to the camera but temporarily withheld from secondary rays during background compilation. */
  pendingMeshes: number;
  /** Surface programs still compiling while a compatible visibility pipeline runs. */
  pendingPrograms: number;
  /** All BLAS commands this frame, including refits. */
  blasBuilds: number;
  /** Full builds, including new geometries and changes to topology. */
  blasRebuilds: number;
  /** In-place updates of existing hierarchies. */
  blasRefits: number;
  /** Subset of full builds scheduled after a large change of shape. */
  blasQualityRebuilds: number;
  /** Meshes sampled asynchronously for deformation this frame. */
  blasSampled: number;
  /** Live geometries with no BLAS command, when reported by the runtime. */
  blasReused: number;
  /** Stable TLAS slots sent to the native backend this frame, including removals. */
  instanceUpdates: number;
  /** Live instances carried forward without rebuilding their world transforms. */
  reusedInstances: number;
  /** Native G-buffer command bundles recorded this frame. */
  prepassBundleBuilds: number;
  /** Draws replayed from a previous frame's G-buffer bundles. */
  prepassReusedDraws: number;
  tlasBuilt: boolean;
  /** True for an in-place TLAS update, false for a full build or no work. */
  tlasRefit: boolean;
  triangles: number;
  materialGroups: number;
  maskedGroups: number;
  decalGroups: number;
  transparentGroups: number;
  coloredShadows: boolean;
  effectInstances: number;
  /** Number of billboard batches, particles placed on GPU and host bytes for placement this frame. */
  particleBatches: number;
  computedParticles: number;
  particleUploadBytes: number;
  /** Bytes of packed position data prepared for CPU-readable nonstandard geometry. */
  preparedVertexBytes: number;
  /** Vertices actually computed this frame. Unchanged inputs reuse the buffer. */
  deformedVertices: number;
  deformationUploadBytes: number;
  normalUploadBytes: number;
  materialUploadBytes: number;
  sampledTextures: number;
  cubeTextures: number;
  /** Direct 3D density or color fields, including GPU storage textures. */
  volumeTextures: number;
  packedTextures: number;
  textureCopies: number;
  skippedTextures: number;
  fallbackMaterials: number;
  partialMaterials: number;
  /** Number of distinct active secondary TSL programs and the records using them. */
  materialPrograms: number;
  programmedMaterials: number;
  /** Zero-vertex warmup submissions in the main color view this frame. */
  prewarmedDraws: number;
  /** Deformation stages prepared this frame and time spent building them. */
  prewarmedStages: number;
  materialWarmupMs: number;
  /** Single scattering from bounded sources, up to the first visible surface. */
  fogScattering: boolean;
  /** The nearest opt-in alpha-blended surface has a separate glossy guide. */
  thinReflections: boolean;
  volumes: number;
  skippedVolumes: number;
  denoiser: Exclude<NonNullable<HybridOptions["denoiser"]>, "auto">;
  upscaler: Exclude<Upscaler, "auto"> | "dlss-rr" | "metalfx-denoised";
  /** Provider version reported by the active SDK context. */
  upscalerVersion: string | null;
  reconstructionFallback: string | null;
  outputWidth: number;
  outputHeight: number;
  /** Latest sampled GPU time for the primary view, excluding presentation. */
  viewGpuMs: number | null;
  dynamicResolution: boolean;
  /** Reason requested GPU feedback is inactive for this view. */
  dynamicResolutionFallback: "gpu-timestamps-unavailable" | null;
  /** Adaptive sampling budget level at the lower resolution limit. */
  rayBudgetLevel: number;
  renderWidth: number;
  renderHeight: number;
  historyFrames: number;
  /** Spatially bounded lighting changes in the latest reprojection. */
  localLightRegions: number;
  localMotionRegions: number;
  /** Total reserved surface-probe and arbitration storage for this view. */
  irradianceProbeBytes: number;
  /** GPU bytes reserved for sparse ray coverage. Zero when disabled or unavailable. */
  coverageRepairBytes: number;
  movingInstances: number;
  motionUploadBytes: number;
  /** Shared dispatch size, followed by the effective sampling extents. */
  rayWidth: number;
  rayHeight: number;
  shadowRayWidth: number;
  shadowRayHeight: number;
  diffuseRayWidth: number;
  diffuseRayHeight: number;
  reflectionRayWidth: number;
  reflectionRayHeight: number;
}

export function clamp(v: number, lo: number, hi: number) {
  if (!Number.isFinite(v)) throw new RangeError("Hybrid rendering requires finite settings");
  return Math.max(lo, Math.min(hi, v));
}

export const emptyStats = (): HybridStats => ({
  pipelineSource: null,
  visibilityPasses: 0,
  materialBinning: false,
  materialBinningReason: null,
  materialBinTiles: 0,
  materialBinBytes: 0,
  active: false,
  bounce: false,
  diffuseBounces: 0,
  tracedSky: false,
  raySampling: null,
  radianceCache: false,
  radianceCacheReason: null,
  reflectionMode: null,
  reflectionGuide: false,
  materialGuideBytes: 0,
  materialGuideReason: null,
  specularAA: false,
  reflectionDenoisingBytes: 0,
  reflectionGuideReason: null,
  reflectionHistory: false,
  reflectionHistoryReason: null,
  lights: 0,
  instances: 0,
  skippedMeshes: 0,
  pendingMeshes: 0,
  pendingPrograms: 0,
  upscaler: "off",
  rasterReason: null,
  upscalerVersion: null,
  reconstructionFallback: null,
  outputWidth: 0,
  outputHeight: 0,
  viewGpuMs: null,
  dynamicResolution: false,
  dynamicResolutionFallback: null,
  rayBudgetLevel: 0,
  renderWidth: 0,
  renderHeight: 0,
  denoiser: "off",
  historyFrames: 0,
  localLightRegions: 0,
  localMotionRegions: 0,
  irradianceProbeBytes: 0,
  coverageRepairBytes: 0,
  movingInstances: 0,
  motionUploadBytes: 0,
  materialUploadBytes: 0,
  sampledTextures: 0,
  cubeTextures: 0,
  volumeTextures: 0,
  packedTextures: 0,
  textureCopies: 0,
  skippedTextures: 0,
  fallbackMaterials: 0,
  partialMaterials: 0,
  materialPrograms: 0,
  programmedMaterials: 0,
  prewarmedDraws: 0,
  prewarmedStages: 0,
  materialWarmupMs: 0,
  fogScattering: false,
  thinReflections: false,
  volumes: 0,
  skippedVolumes: 0,
  blasBuilds: 0,
  blasRebuilds: 0,
  blasRefits: 0,
  blasQualityRebuilds: 0,
  blasSampled: 0,
  blasReused: 0,
  instanceUpdates: 0,
  reusedInstances: 0,
  prepassBundleBuilds: 0,
  prepassReusedDraws: 0,
  tlasBuilt: false,
  tlasRefit: false,
  triangles: 0,
  materialGroups: 0,
  maskedGroups: 0,
  decalGroups: 0,
  transparentGroups: 0,
  coloredShadows: false,
  effectInstances: 0,
  particleBatches: 0,
  computedParticles: 0,
  particleUploadBytes: 0,
  preparedVertexBytes: 0,
  deformedVertices: 0,
  deformationUploadBytes: 0,
  normalUploadBytes: 0,
  rayWidth: 0,
  rayHeight: 0,
  shadowRayWidth: 0,
  shadowRayHeight: 0,
  diffuseRayWidth: 0,
  diffuseRayHeight: 0,
  reflectionRayWidth: 0,
  reflectionRayHeight: 0,
});

export type { RayTracingQuality } from "./hybrid-quality.ts";

export interface RayTracingOptions extends HybridOptions {
  /** Lighting and reconstruction defaults. Individual overrides take precedence. */
  quality?: RayTracingQuality;
  ambientOcclusion?: boolean;
  reflections?: boolean;
  globalIllumination?: boolean;
}

export function checkHybridOptions(options: RayTracingOptions) {
  for (const key of hybridSettingKeys) {
    const value = options[key];
    if (value === undefined) continue;
    const error = hybridSettingError(key, value);
    if (error) throw new RangeError(error);
  }
  for (const name of ["materialWarmupMs", "materialBinBudgetMiB"] as const) {
    const budget = options[name];
    if (budget !== undefined && (!Number.isFinite(budget) || budget < 0))
      throw new RangeError(name + " must be a finite nonnegative number");
  }
  for (const name of ["finiteLightSpecular", "reflectionGuide", "specularAA", "reflectionDenoising", "materialBinning", "retainedPrepass"] as const) {
    if (options[name] !== undefined && typeof options[name] !== "boolean")
      throw new TypeError(name + " must be a boolean");
  }
}

// All effects share a dispatch. An inactive signal inherits the finest active
// grid so that overriding a disabled effect cannot increase the cost.
export function planRayGrid(options: HybridOptions) {
  const stride = (scale = options.rayScale) => scale === 0.5 ? 2 : 1;
  const visible = options.shadows !== false || ((options.aoSamples ?? 8) >= 1 && (options.aoRadius ?? 1) > 0);
  const shadow = visible ? stride(options.shadowRayScale) : undefined;
  const diffuse = (options.diffuseSamples ?? 0) >= 1 ? stride(options.diffuseRayScale) : undefined;
  const reflection = (options.reflectionSamples ?? 0) >= 1 ? stride(options.reflectionRayScale) : undefined;
  const active = [shadow, diffuse, reflection];
  const dispatch = active.includes(1) ? 1 : active.includes(2) ? 2 : stride();
  return {
    dispatch,
    shadow: shadow ?? dispatch,
    diffuse: diffuse ?? dispatch,
    reflection: reflection ?? dispatch,
    hasHalf: dispatch === 2 || active.includes(2),
    mixed: dispatch === 1 && active.includes(2),
  } as const;
}

export type RayGrid = ReturnType<typeof planRayGrid>;

export function viewUpscaler(options: HybridOptions) {
  return options.upscaler ?? (options.targetFps || options.maxRenderPixels ? "temporal" : "off");
}

// A joint provider can fall back per view. Keep the fallback resources
// available even when the provider handles the current frame.
export function planSampling(options: HybridOptions) {
  const requested = options.raySampling ?? (options.targetFps ? "adaptive" : "fixed");
  const reflections = (options.reflectionSamples ?? 0) >= 1;
  const reuseMode = reflections && options.reflectionMode !== "hardware" ? options.reflectionMode : undefined;
  const reuse = !!reuseMode;
  const diffuse = (options.diffuseSamples ?? 0) >= 1;
  const bounces = diffuse ? options.diffuseBounces : undefined;
  const cache = !!options.radianceCache && diffuse;
  const denoiser = options.denoiser ?? (requested === "adaptive" || cache ? "temporal" : "spatial");
  const joint = denoiser === "dlss-rr" || denoiser === "metalfx-denoised";
  const accumulate = denoiser === "temporal" || denoiser === "auto" || joint;
  const upscale = viewUpscaler(options);
  const grid = planRayGrid(options);
  const adaptive = requested === "adaptive" && accumulate;
  const feedback = adaptive || (cache && accumulate);
  return {
    grid,
    filter: accumulate ? "temporal" : denoiser === "off" ? "off" : "spatial",
    resolve: grid.hasHalf || denoiser !== "off",
    reconstruct: reuse || upscale !== "off" || denoiser === "oidn" || joint,
    motion: reuse || accumulate || upscale !== "off",
    validateColor: reuse || feedback,
    bounces,
    trackEmission: !!bounces || cache,
    probes: !!bounces && accumulate && !joint && !cache && (options.irradianceProbes ?? bounces >= 2),
    classifyReflections: adaptive && reflections,
    // Velocity and previous HDR use two sampled slots together. Adaptive
    // feedback and the diffuse cache share just the velocity slot.
    historyTextures: reuse ? 2 : Number(feedback),
    reuseMode,
    accumulate,
    requested,
  } as const;
}

export function effectiveSampling(requested: RaySampling, lightingHistory: boolean): RaySampling {
  return requested === "adaptive" && !lightingHistory ? "sobol" : requested;
}

/** Resolve the same controls for an installed renderer, a standalone pass
 * or a bundled application. Explicit effect switches override sample counts. */
export function rayTracingOptions(options: RayTracingOptions = {}): HybridOptions {
  const { quality = "high", ambientOcclusion, reflections, globalIllumination, ...settings } = options;
  checkHybridOptions(options);
  const preset = qualityProfiles[quality];
  const overrides = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
  const result: HybridOptions = {
    shadows: true,
    upscaler: "auto",
    denoiser: "temporal",
    raySampling: options.targetFps ? "adaptive" : "fixed",
    reflectionMode: "hardware",
    ...preset,
    ...overrides,
  };
  // A positive switch can enable a lobe omitted by a cheap profile. A zero
  // sample override is intentional, and an explicit disable always wins.
  const diffuse = globalIllumination === false ? 0 :
    options.diffuseSamples ?? (globalIllumination && !preset.diffuseSamples ? 1 : preset.diffuseSamples);
  const specular = reflections === false ? 0 :
    options.reflectionSamples ?? (reflections && !preset.reflectionSamples ? 2 : preset.reflectionSamples);
  // When both indirect lobes trace their own visibility, a separate AO
  // pass counts local blockers twice. An explicit AO request still wins.
  const complete = options.diffuseBounces && diffuse >= 1 && specular >= 1;
  if (ambientOcclusion === false || (complete && ambientOcclusion !== true && options.aoSamples === undefined))
    result.aoSamples = 0;
  result.diffuseSamples = diffuse;
  result.reflectionSamples = specular;
  return result;
}
