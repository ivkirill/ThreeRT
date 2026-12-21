//! One Windows V8 isolate per page. The host owns the frame loop.
//! The DLL exports a C ABI for JS values. No JS bootstrap or Node runtime is used.
use super::*;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
struct Task {
    data: *mut c_void,
    run: jsr_task_run_cb,
    dispose: jsr_data_delete_cb,
    hint: *mut c_void,
}
// V8 transfers the opaque task to the foreground thread through post().
// It is run only there, and its deleter is invoked exactly once.
unsafe impl Send for Task {}
impl Drop for Task {
    fn drop(&mut self) {
        if let Some(f) = self.dispose {
            unsafe { f(self.data, self.hint) }
        }
    }
}
type Queue = Mutex<VecDeque<Task>>;
thread_local! {
 pub(super) static ENV:Cell<napi_env>=const {Cell::new(null_mut())};
 static QUEUE:Cell<*const Queue>=const {Cell::new(std::ptr::null())};
}
unsafe extern "C" fn post(
    queue: *mut c_void,
    data: *mut c_void,
    run: jsr_task_run_cb,
    dispose: jsr_data_delete_cb,
    hint: *mut c_void,
) {
    let queue = unsafe { &*(queue as *const Queue) };
    queue.lock().unwrap().push_back(Task {
        data,
        run,
        dispose,
        hint,
    });
}
unsafe extern "C" fn release_queue(p: *mut c_void, _: *mut c_void) {
    drop(unsafe { Arc::from_raw(p as *const Queue) });
}
pub struct Context {
    ctx: Ctx,
    runtime: jsr_runtime,
    env_scope: jsr_napi_env_scope,
    handles: napi_handle_scope,
    queue: Arc<Queue>,
}
impl Context {
    pub fn new() -> Self {
        assert!(
            ENV.get().is_null(),
            "only one active ThreeRT page per thread"
        );
        let queue = Arc::new(Queue::default());
        unsafe {
            let (mut config, mut runtime, mut env, mut env_scope, mut handles) =
                (null_mut(), null_mut(), null_mut(), null_mut(), null_mut());
            assert_eq!(jsr_create_config(&mut config), 0);
            assert_eq!(
                jsr_config_set_task_runner(
                    config,
                    Arc::into_raw(queue.clone()).cast_mut().cast(),
                    Some(post),
                    Some(release_queue),
                    null_mut()
                ),
                0
            );
            let rc = jsr_create_runtime(config, &mut runtime);
            assert_eq!(jsr_delete_config(config), 0);
            assert_eq!(rc, 0);
            assert_eq!(jsr_runtime_get_node_api_env(runtime, &mut env), 0);
            assert_eq!(jsr_open_napi_env_scope(env, &mut env_scope), 0);
            assert_eq!(napi_open_handle_scope(env, &mut handles), 0);
            ENV.set(env);
            QUEUE.set(Arc::as_ptr(&queue));
            Self {
                ctx: Ctx(env),
                runtime,
                env_scope,
                handles,
                queue,
            }
        }
    }
    pub fn ctx(&self) -> Ctx {
        self.ctx
    }
}
impl Drop for Context {
    fn drop(&mut self) {
        let env = self.ctx.0;
        QUEUE.set(std::ptr::null());
        ENV.set(null_mut());
        // Release the queue lock before invoking a task deleter.
        let pending = std::mem::take(&mut *self.queue.lock().unwrap());
        drop(pending);
        unsafe {
            assert_eq!(napi_close_handle_scope(env, self.handles), 0);
            assert_eq!(jsr_close_napi_env_scope(env, self.env_scope), 0);
            assert_eq!(jsr_delete_runtime(self.runtime), 0);
        }
    }
}
impl Ctx {
    pub fn eval(self, s: &str, name: &str) -> NativeResult {
        let name = CString::new(name).map_err(|_| "invalid script name")?;
        let mut result = null_mut();
        let rc = unsafe { jsr_run_script(self.0, self.str(s).0, name.as_ptr(), &mut result) };
        self.result(rc, result)
    }
    pub fn pump(self) -> Result<(), String> {
        if self.0 != ENV.get() || QUEUE.get().is_null() {
            return Err("no live V8 page".into());
        }
        // Snapshot the pending work so a task re-posting itself cannot stall rendering.
        let queue = unsafe { &*QUEUE.get() };
        let n = queue.lock().unwrap().len().min(64);
        for _ in 0..n {
            let Some(task) = queue.lock().unwrap().pop_front() else {
                break;
            };
            let rc = unsafe { jsr_run_task(self.0, task.run, task.data) };
            if rc != 0 {
                return Err(format!("V8 task failed ({rc})"));
            }
        }
        let mut drained = false;
        let rc = unsafe { jsr_drain_microtasks(self.0, -1, &mut drained) };
        if rc != 0 || !drained {
            return Err(format!("V8 microtasks failed ({rc})"));
        }
        Ok(())
    }
}
