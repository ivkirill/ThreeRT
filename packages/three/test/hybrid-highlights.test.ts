import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { checkHybridOptions } from "../src/hybrid-options.ts";
import { setupDirectLights } from "../src/hybrid-highlights.ts";
import { LightWriter, sourceRadius } from "../src/hybrid-lights.ts";

test("only standard point and spot sources change the standard light list", () => {
  assert.throws(() => checkHybridOptions({ finiteLightSpecular: 1 as unknown as boolean }), /finiteLightSpecular/);
  const renderer = {} as T.WebGPURenderer;
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const material = new T.MeshStandardNodeMaterial();
  const object = new T.Mesh(new T.PlaneGeometry(), material);
  const light = new T.PointLight();
  const lightsNode = new T.LightsNode().setLights([light]);
  const base = { renderer, scene, camera, material, object, lightsNode };
  function setup(overrides: Partial<typeof base> = {}) {
    const builder = { ...base, ...overrides };
    setupDirectLights(builder, 0, true);
    return builder.lightsNode;
  }
  assert.notEqual(setup(), lightsNode);
  const sun = new T.DirectionalLight();
  sun.userData.radius = 1;
  const distant = new T.LightsNode().setLights([sun]);
  assert.equal(setup({ lightsNode: distant }), distant);

  light.userData.radius = 0;
  const local = setup();
  assert.notEqual(local, lightsNode);
  assert.deepEqual(local.getLights(), [light]);
  assert.equal(lightsNode.setupDirectLight, T.LightsNode.prototype.setupDirectLight);
  const custom = new T.MeshStandardNodeMaterial();
  custom.lightsNode = new T.LightsNode().setLights([new T.SpotLight()]);
  assert.equal(setup({ material: custom }), lightsNode);
  custom.lightsNode = null;
  custom.setupLightingModel = () => new T.PhysicalLightingModel();
  assert.equal(setup({ material: custom }), lightsNode);
  class CustomLights extends T.LightsNode {}
  const special = new CustomLights().setLights([light]);
  assert.equal(setup({ lightsNode: special }), special);
});

test("explicit radius agrees with shadow sampling while the implicit shadow default stays separate", () => {
  const light = new T.SpotLight();
  const writer = new LightWriter();
  const radius = () => writer.write(light, new Float32Array(16), 0, 4, 8, 12);
  for (const value of [0, 0.25, 2, 2000]) {
    light.userData.radius = value;
    assert.equal(sourceRadius(light, 0), Math.min(1000, value));
    assert.equal(radius(), sourceRadius(light, 0));
  }
  for (const value of [undefined, NaN, -1, Infinity, "1"]) {
    light.userData.radius = value;
    assert.equal(sourceRadius(light, 0), 0);
    assert.equal(radius(), writer.defaultRadius);
  }
});
