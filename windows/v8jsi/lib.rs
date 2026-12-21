#![allow(
    non_camel_case_types,
    non_upper_case_globals,
    non_snake_case,
    dead_code,
    unsafe_op_in_unsafe_fn
)]
include!(concat!(env!("OUT_DIR"), "/ffi.rs"));
use std::{
    cell::Cell,
    ffi::{CString, c_void},
    ptr::null_mut,
};
#[repr(transparent)]
#[derive(Default, Copy, Clone)]
pub struct Value(napi_value);
#[derive(Clone, Copy)]
pub struct Ctx(napi_env);

pub type NativeResult = Result<Value, String>;
pub enum TypedArrayType {
    Uint8,
}
type Callback = dyn Fn(Ctx, Value, &[Value]) -> NativeResult;
#[path = "runtime.rs"]
mod runtime;
pub use runtime::Context;
use runtime::ENV;
unsafe extern "C" fn cleanup(_: napi_env, data: *mut c_void, _: *mut c_void) {
    drop(Box::from_raw(data as *mut Box<Callback>))
}
unsafe extern "C" fn dispatch(e: napi_env, info: napi_callback_info) -> napi_value {
    let mut data = null_mut();
    let mut this = null_mut();
    let mut args = [Value::default(); 32];
    let mut len = args.len();
    assert_eq!(
        napi_get_cb_info(
            e,
            info,
            &mut len,
            args.as_mut_ptr().cast(),
            &mut this,
            &mut data
        ),
        0
    );
    if len > args.len() {
        napi_throw_error(e, std::ptr::null(), c"too many native arguments".as_ptr());
        return null_mut();
    }
    let f = &*(data as *mut Box<Callback>);
    match f(Ctx(e), Value(this), &args[..len]) {
        Ok(v) => v.0,
        Err(s) => {
            napi_throw(e, Ctx(e).str(&s).0);
            null_mut()
        }
    }
}
fn value(f: impl FnOnce(*mut napi_value) -> napi_status) -> Value {
    let mut p = null_mut();
    assert_eq!(f(&mut p), 0);
    Value(p)
}
impl Ctx {
    pub fn scope<T>(self, f: impl FnOnce() -> T) -> T {
        unsafe {
            let mut s = null_mut();
            assert_eq!(napi_open_handle_scope(self.0, &mut s), 0);
            let r = f();
            assert_eq!(napi_close_handle_scope(self.0, s), 0);
            r
        }
    }
    pub fn call(self, f: Value, this: Option<Value>, args: &[Value]) -> NativeResult {
        unsafe {
            let mut v = null_mut();
            let rc = napi_call_function(
                self.0,
                this.unwrap_or_else(|| self.undefined()).0,
                f.0,
                args.len(),
                args.as_ptr().cast(),
                &mut v,
            );
            self.result(rc, v)
        }
    }
    fn result(self, rc: napi_status, v: napi_value) -> NativeResult {
        unsafe {
            if rc == 0 {
                return Ok(Value(v));
            }
            let x = value(|p| napi_get_and_clear_last_exception(self.0, p));
            Err(format!(
                "NAPI {rc}: {}",
                if x.is_object(self) {
                    x.get(self, "stack").to_string(self)
                } else {
                    x.to_string(self)
                }
            ))
        }
    }
    pub fn function(self, f: impl Fn(Ctx, Value, &[Value]) -> NativeResult + 'static) -> Value {
        unsafe {
            let data = Box::into_raw(Box::new(Box::new(f) as Box<Callback>)).cast();
            let v = value(|p| {
                napi_create_function(self.0, c"native".as_ptr(), 6, Some(dispatch), data, p)
            });
            assert_eq!(
                napi_add_finalizer(self.0, v.0, data, Some(cleanup), null_mut(), null_mut()),
                0
            );
            v
        }
    }
    pub fn global(self) -> Value {
        value(|p| unsafe { napi_get_global(self.0, p) })
    }
    pub fn object(self) -> Value {
        value(|p| unsafe { napi_create_object(self.0, p) })
    }
    pub fn array(self, items: &[Value]) -> Value {
        unsafe {
            let a = value(|p| napi_create_array_with_length(self.0, items.len(), p));
            for (i, v) in items.iter().enumerate() {
                assert_eq!(napi_set_element(self.0, a.0, i as _, v.0), 0)
            }
            a
        }
    }
    pub fn typed_array(self, _: TypedArrayType, n: usize, bytes: &[u8]) -> Value {
        unsafe {
            assert_eq!(n, bytes.len());
            let mut raw = null_mut();
            let a = value(|p| napi_create_arraybuffer(self.0, n, &mut raw, p));
            if n > 0 {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), raw.cast(), n)
            }
            value(|p| napi_create_typedarray(self.0, 1, n, a.0, 0, p))
        }
    }
    pub fn str(self, s: &str) -> Value {
        value(|p| unsafe { napi_create_string_utf8(self.0, s.as_ptr().cast(), s.len(), p) })
    }
    pub fn num(self, n: f64) -> Value {
        value(|p| unsafe { napi_create_double(self.0, n, p) })
    }
    pub fn null(self) -> Value {
        value(|p| unsafe { napi_get_null(self.0, p) })
    }
    pub fn undefined(self) -> Value {
        value(|p| unsafe { napi_get_undefined(self.0, p) })
    }
    pub fn gc(self) {
        unsafe {
            jsr_collect_garbage(self.0);
        }
    }
}
impl Value {
    pub fn set(self, c: Ctx, key: &str, v: Value) {
        let k = CString::new(key).unwrap();
        unsafe { assert_eq!(napi_set_named_property(c.0, self.0, k.as_ptr(), v.0), 0) }
    }
    pub fn get(self, c: Ctx, key: &str) -> Value {
        let k = CString::new(key).unwrap();
        value(|p| unsafe { napi_get_named_property(c.0, self.0, k.as_ptr(), p) })
    }
    pub fn at(self, c: Ctx, i: u32) -> Value {
        value(|p| unsafe { napi_get_element(c.0, self.0, i, p) })
    }
    pub fn len(self, c: Ctx) -> u32 {
        self.get(c, "length").to_u32(c)
    }
    fn kind(self, c: Ctx) -> u32 {
        let mut n = 0;
        if !self.0.is_null() {
            unsafe { assert_eq!(napi_typeof(c.0, self.0, &mut n), 0) }
        }
        n
    }
    pub fn is_object(self, c: Ctx) -> bool {
        matches!(self.kind(c), 6 | 7)
    }
    pub fn is_function(self, c: Ctx) -> bool {
        self.kind(c) == 7
    }
    pub fn is_nullish(self) -> bool {
        self.kind(Ctx(ENV.get())) <= 1
    }
    pub fn is_array(self, c: Ctx) -> bool {
        let mut b = false;
        unsafe {
            napi_is_array(c.0, self.0, &mut b);
        }
        b
    }
    pub fn truthy(self, c: Ctx) -> bool {
        unsafe {
            let mut b = false;
            let v = value(|p| napi_coerce_to_bool(c.0, self.0, p));
            napi_get_value_bool(c.0, v.0, &mut b);
            b
        }
    }
    pub fn to_num(self, c: Ctx) -> f64 {
        unsafe {
            let mut n = f64::NAN;
            if napi_get_value_double(c.0, self.0, &mut n) != 0 {
                let v = value(|p| napi_coerce_to_number(c.0, self.0, p));
                napi_get_value_double(c.0, v.0, &mut n);
            }
            n
        }
    }
    pub fn to_u32(self, c: Ctx) -> u32 {
        self.to_num(c) as u32
    }
    pub fn to_i32(self, c: Ctx) -> i32 {
        self.to_num(c) as i32
    }
    pub fn to_string(self, c: Ctx) -> String {
        unsafe {
            let v = value(|p| napi_coerce_to_string(c.0, self.0, p));
            let mut n = 0;
            assert_eq!(
                napi_get_value_string_utf8(c.0, v.0, null_mut(), 0, &mut n),
                0
            );
            let mut b = vec![0; n + 1];
            assert_eq!(
                napi_get_value_string_utf8(c.0, v.0, b.as_mut_ptr().cast(), n + 1, &mut n),
                0
            );
            String::from_utf8_lossy(&b[..n]).into_owned()
        }
    }
    pub fn bytes(self, c: Ctx) -> Option<Vec<u8>> {
        unsafe {
            let mut buf = self.0;
            let mut off = 0;
            let mut n = 0;
            let mut kind = 0;
            let mut typed = false;
            napi_is_typedarray(c.0, self.0, &mut typed);
            if typed {
                if napi_get_typedarray_info(
                    c.0,
                    self.0,
                    &mut kind,
                    &mut n,
                    null_mut(),
                    &mut buf,
                    &mut off,
                ) != 0
                {
                    return None;
                }
                n = n.checked_mul(*[1, 1, 1, 2, 2, 4, 4, 4, 8, 8, 8].get(kind as usize)?)?;
            }
            let mut p = null_mut();
            let mut size = 0;
            if napi_get_arraybuffer_info(c.0, buf, &mut p, &mut size) != 0 {
                return None;
            }
            if !typed {
                n = size
            }
            if n == 0 {
                return Some(vec![]);
            }
            if p.is_null() || off.checked_add(n)? > size {
                return None;
            }
            Some(std::slice::from_raw_parts(p.cast::<u8>().add(off), n).to_vec())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn embedded_scene_is_replaced_without_host_globals_or_stale_callbacks() {
        for _ in 0..2 {
            let page = Context::new();
            let c = page.ctx();
            c.scope(|| {
                let fresh = c.eval(
                    "[typeof process,typeof require,typeof Buffer,typeof previousPage].every(t=>t==='undefined')",
                    "fresh.js",
                ).unwrap();
                assert!(fresh.truthy(c));
                c.global().set(c,"previousPage",c.num(1.));
                c.global().set(c, "slice", c.function(|c,_,args|{
                    let data = args.first().and_then(|v| v.bytes(c)).ok_or("expected bytes")?;
                    Ok(c.typed_array(TypedArrayType::Uint8,data.len(),&data))
                }));
                let data = c.eval("slice(new Uint8Array([0,5,8,2]).subarray(1,3))","slice.js").unwrap();
                assert_eq!(data.bytes(c),Some(vec![5,8]));
                assert!(c.eval("slice()","failure.js").is_err());
                c.eval("Promise.resolve(42).then(x=>globalThis.answer=x)","pending.js").unwrap();
                c.pump().unwrap();
                assert_eq!(c.global().get(c,"answer").to_num(c),42.);
            });
        }
    }
}
