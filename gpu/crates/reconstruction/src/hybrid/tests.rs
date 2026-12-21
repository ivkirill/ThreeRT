use super::*;

// Exercise the packing pipelines and the exact reset bit a provider sees,
// without loading a native SDK or requiring a physical GPU.
struct Probe(std::vec::IntoIter<bool>);

impl UpscaleProvider for Probe {
    fn prepare(&mut self, _: &Context, size: ReconstructionSize) -> Result<crate::Prepared> {
        Ok(crate::Prepared::ready(size))
    }

    fn resize_input(&mut self, _: ReconstructionSize) -> bool {
        true
    }

    fn encode(
        &mut self,
        frame: ReconstructionFrame<'_>,
        _: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>> {
        assert_eq!(self.0.next(), Some(frame.reset));
        Ok(None)
    }
}

impl JointProvider for Probe {
    fn prepare(&mut self, _: &Context, size: ReconstructionSize) -> Result<crate::Prepared> {
        Ok(crate::Prepared::ready(size))
    }

    fn encode(
        &mut self,
        frame: ReconstructionFrame<'_>,
        _: JointGuides<'_>,
        encoder: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>> {
        UpscaleProvider::encode(self, frame, encoder)
    }
}

#[test]
fn rebinding_inputs_preserves_display_history() {
    let desc = wgpu::InstanceDescriptor {
        backends: wgpu::Backends::NOOP,
        backend_options: wgpu::BackendOptions {
            noop: wgpu::NoopBackendOptions::enabled(),
            ..Default::default()
        },
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    };
    let (instance, adapter) =
        pollster::block_on(threert_gpu::select_adapter(desc, Default::default(), false)).unwrap();
    let g = pollster::block_on(Context::request(
        instance,
        adapter,
        Default::default(),
        wgpu::Features::empty(),
        None,
    ))
    .unwrap();
    let texture = |side, format| {
        g.device.create_texture(&wgpu::TextureDescriptor {
            label: None,
            size: wgpu::Extent3d {
                width: side,
                height: side,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: Usage::TEXTURE_BINDING
                | if side == 32 {
                    Usage::STORAGE_BINDING | Usage::COPY_DST
                } else {
                    Usage::empty()
                },
            view_formats: &[],
            texture_binding_view_dimension: None,
        })
    };
    let movement = |rows: u64| {
        g.device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: rows * 64,
            usage: wgpu::BufferUsages::STORAGE,
            mapped_at_creation: false,
        })
    };
    let inputs = |side, output| Inputs {
        color: texture(side, Rgba16Float),
        depth: texture(side, Depth32Float),
        velocity: Some(texture(side, Rgba16Float)),
        normal_id: texture(side, Rgba16Float),
        movement: Some(movement(32)),
        specular: None,
        output,
    };
    let size = ReconstructionSize {
        input: [16; 2],
        output: [32; 2],
        dynamic: false,
    };
    for joint in [false, true] {
        let probe = Box::new(Probe(
            vec![true, false, false, false, true, true, true, false].into_iter(),
        ));
        let mut view = View::new(&g, size, "probe").unwrap();
        view.provider = if joint {
            Provider::Joint(probe)
        } else {
            Provider::Upscale("probe", probe)
        };
        let draw = |view: &mut View, t: &Inputs, z, reset| {
            let mut camera = Camera {
                projection: [0.; 16],
                view: [0.; 16],
                jitter: [0.; 2],
                reset,
            };
            camera.projection[10] = -1.;
            camera.projection[11] = -1.;
            camera.projection[14] = z;
            let mut encoder = g.device.create_command_encoder(&Default::default());
            view.encode(&g, t.clone(), camera, &mut encoder).unwrap();
            g.queue.submit([encoder.finish()]);
        };
        let mut t = inputs(16, texture(32, Rgba16Float));
        draw(&mut view, &t, -0.1, false);
        let packed = view.signals.as_ref().unwrap().base.signals[0].clone();
        let group = view.bindings.as_ref().unwrap().base.clone();
        t.movement.take().unwrap().destroy();
        t.movement = Some(movement(64));
        draw(&mut view, &t, -0.1, false);
        assert_eq!(view.bindings.as_ref().unwrap().base != group, joint);
        t.color = texture(16, Rgba16Float);
        draw(&mut view, &t, -0.1, false);
        assert_ne!(view.bindings.as_ref().unwrap().base, group);
        t.specular = Some(texture(16, Rgba16Float));
        draw(&mut view, &t, -0.1, false);
        assert_eq!(view.signals.as_ref().unwrap().base.signals[0], packed);
        draw(&mut view, &t, -0.1, true);
        draw(&mut view, &t, -0.2, false);
        t.output = texture(32, Rgba16Float);
        draw(&mut view, &t, -0.2, false);
        let smaller = ReconstructionSize {
            input: [12; 2],
            ..size
        };
        assert_eq!(view.resize_input(smaller, "probe"), !joint);
        if !joint {
            t = inputs(12, t.output);
            draw(&mut view, &t, -0.2, false);
            assert_ne!(view.signals.as_ref().unwrap().base.signals[0], packed);
        }
    }
}
