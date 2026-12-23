#![cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]

use threert_webgpu as webgpu;
use webgpu::gpu::{is_lost, retire_lost_device};

#[test]
fn replace_destroyed_device_between_pages() {
    let opts = webgpu::GpuOptions::default();
    let mut gpu = webgpu::init(&opts).unwrap();
    for _ in 0..10 {
        retire_lost_device();
        assert!(std::sync::Arc::ptr_eq(&webgpu::init(&opts).unwrap(), &gpu));
        gpu.device.destroy();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !is_lost() && std::time::Instant::now() < deadline {
            webgpu::poll();
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(is_lost());
        assert!(webgpu::init(&opts).is_err());
        retire_lost_device();
        assert!(webgpu::gpu().is_none());
        let next = webgpu::init(&opts).unwrap();
        // wgpu IDs are scoped to an instance and can compare equal across instances.
        assert!(!std::sync::Arc::ptr_eq(&next, &gpu));
        drop(gpu);
        assert!(!is_lost());
        assert!(webgpu::gpu::LOST.lock().unwrap().is_none());
        let off = webgpu::Offscreen::new(4, 4, wgpu::TextureFormat::Bgra8Unorm);
        assert_eq!(off.read_rgba(true).unwrap().len(), 4 * 4 * 4);
        webgpu::wait_idle();
        gpu = next;
    }
}
