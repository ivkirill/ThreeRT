//! V8 adapter for trusted, bundled ThreeRT scripts. Values are slots in a single
//! synchronous entry into V8. A nested callback gets its own slot table.
use std::{
    cell::{Cell, RefCell},
    marker::PhantomData,
    rc::Rc,
    sync::Once,
};
type FnHost = Rc<dyn Fn(Ctx, Value, &[Value]) -> NativeResult>;
#[derive(Default)]
struct Callbacks {
    functions: RefCell<Vec<FnHost>>,
    collect: Cell<bool>,
}
pub type NativeResult = Result<Value, String>;
pub enum TypedArrayType {
    Uint8,
}
#[derive(Copy, Clone, Debug, PartialEq, Eq, Default)]
pub struct Value {
    turn: u64,
    index: usize,
    local: PhantomData<Rc<()>>,
}
#[derive(Copy, Clone)]
pub struct Ctx(PhantomData<Rc<()>>);
struct Entry<'a, 's, 'i> {
    scope: &'a v8::PinScope<'s, 'i>,
    callbacks: &'a Callbacks,
    values: RefCell<Vec<v8::Local<'s, v8::Value>>>,
    turn: u64,
}
type Raw = *const ();
thread_local! {
    static ACTIVE:Cell<Raw>=const{Cell::new(std::ptr::null())};
    static NEXT:Cell<u64>=const{Cell::new(0)};
}
fn active<T>(f: impl for<'a, 's, 'i> FnOnce(&Entry<'a, 's, 'i>) -> T) -> T {
    let ptr = ACTIVE.get();
    assert!(!ptr.is_null());
    // Each entry lives on this thread's stack until the guard restores the
    // previous entry. The closure cannot return a borrow of the slot table.
    unsafe { f(&*ptr.cast::<Entry<'_, '_, '_>>()) }
}
fn enter<'a, 's, 'i, T>(
    scope: &'a v8::PinScope<'s, 'i>,
    callbacks: &'a Callbacks,
    f: impl FnOnce(&Entry<'a, 's, 'i>) -> T,
) -> T {
    let turn = NEXT.get().checked_add(1).unwrap();
    NEXT.set(turn);
    let entry = Entry {
        scope,
        callbacks,
        values: RefCell::new(Vec::new()),
        turn,
    };
    struct Restore(Raw);
    impl Drop for Restore {
        fn drop(&mut self) {
            ACTIVE.set(self.0)
        }
    }
    let _guard = Restore(ACTIVE.replace(std::ptr::from_ref(&entry).cast()));
    f(&entry)
}
impl<'a, 's, 'i> Entry<'a, 's, 'i> {
    fn put(&self, x: impl Into<v8::Local<'s, v8::Value>>) -> Value {
        let mut v = self.values.borrow_mut();
        let index = v.len();
        v.push(x.into());
        Value {
            turn: self.turn,
            index,
            local: PhantomData,
        }
    }
    fn get(&self, key: Value) -> v8::Local<'s, v8::Value> {
        if key.turn == 0 {
            return v8::undefined(self.scope).into();
        }
        assert_eq!(key.turn, self.turn, "value escaped its scope");
        self.values.borrow()[key.index]
    }
    fn string(&self, s: &str) -> v8::Local<'s, v8::String> {
        v8::String::new(self.scope, s).unwrap()
    }
}
pub struct Context {
    context: v8::Global<v8::Context>,
    isolate: RefCell<v8::OwnedIsolate>,
    callbacks: Callbacks,
}
impl Context {
    pub fn new(_: &str) -> Self {
        static BOOT: Once = Once::new();
        BOOT.call_once(|| {
            #[repr(C, align(16))]
            struct Data<const N: usize>([u8; N]);
            static ICU: Data<{ include_bytes!("icudtl.dat").len() }> =
                Data(*include_bytes!("icudtl.dat"));
            v8::icu::set_common_data_77(&ICU.0).expect("V8 ICU 77");
            #[cfg(target_os = "ios")]
            v8::V8::set_flags_from_string("--jitless");
            let platform = v8::new_default_platform(0, false).make_shared();
            v8::V8::initialize_platform(platform);
            v8::V8::initialize();
        });
        let mut isolate = v8::Isolate::new(Default::default());
        let context = {
            v8::scope!(let h,&mut isolate);
            let ctx = v8::Context::new(h, Default::default());
            v8::Global::new(h, ctx)
        };
        Self {
            context,
            isolate: RefCell::new(isolate),
            callbacks: Callbacks::default(),
        }
    }
    pub fn ctx(&self) -> Ctx {
        Ctx(PhantomData)
    }
    pub fn scope<T>(&self, f: impl FnOnce() -> T) -> T {
        let mut isolate = self.isolate.borrow_mut();
        let result = {
            v8::scope!(let h,&mut *isolate);
            let ctx = v8::Local::new(h, &self.context);
            let scope = &mut v8::ContextScope::new(h, ctx);
            v8::tc_scope!(let tc,scope);
            let result = enter(tc, &self.callbacks, |_| f());
            if let Some(error) = tc.exception() {
                eprintln!("[js] {}", error.to_rust_string_lossy(tc));
            }
            result
        };
        // A callback may request collection. Release local handles first.
        if self.callbacks.collect.replace(false) {
            isolate.low_memory_notification();
        }
        result
    }
}
fn callback(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.data().uint32_value(scope).unwrap() as usize;
    active(|outer| {
        let func = outer.callbacks.functions.borrow()[id].clone();
        enter(scope, outer.callbacks, |e| {
            let this = e.put(args.this());
            let argv: Vec<_> = (0..args.length()).map(|i| e.put(args.get(i))).collect();
            match func(Ctx(PhantomData), this, &argv) {
                Ok(result) => rv.set(e.get(result)),
                Err(msg) => {
                    let err = v8::Exception::error(scope, e.string(&msg));
                    scope.throw_exception(err);
                }
            }
        });
    })
}
impl Ctx {
    pub fn eval(self, source: &str, _: &str) -> NativeResult {
        active(|e| {
            let script =
                v8::Script::compile(e.scope, e.string(source), None).ok_or("compile failed")?;
            script
                .run(e.scope)
                .map(|v| e.put(v))
                .ok_or_else(|| "evaluation failed".into())
        })
    }
    pub fn call(self, f: Value, this: Option<Value>, a: &[Value]) -> NativeResult {
        active(|e| {
            let f = v8::Local::<v8::Function>::try_from(e.get(f)).map_err(|_| "not callable")?;
            let argv: Vec<_> = a.iter().map(|v| e.get(*v)).collect();
            f.call(e.scope, e.get(this.unwrap_or_default()), &argv)
                .map(|v| e.put(v))
                .ok_or_else(|| "call failed".into())
        })
    }
    pub fn function(self, f: impl Fn(Ctx, Value, &[Value]) -> NativeResult + 'static) -> Value {
        active(|e| {
            let id = e.callbacks.functions.borrow().len() as u32;
            e.callbacks.functions.borrow_mut().push(Rc::new(f));
            let data = v8::Integer::new_from_unsigned(e.scope, id);
            e.put(
                v8::Function::builder(callback)
                    .data(data.into())
                    .build(e.scope)
                    .unwrap(),
            )
        })
    }
    pub fn global(self) -> Value {
        active(|e| e.put(e.scope.get_current_context().global(e.scope)))
    }
    pub fn object(self) -> Value {
        active(|e| e.put(v8::Object::new(e.scope)))
    }
    pub fn array(self, a: &[Value]) -> Value {
        active(|e| {
            let items: Vec<_> = a.iter().map(|item| e.get(*item)).collect();
            e.put(v8::Array::new_with_elements(e.scope, &items))
        })
    }
    pub fn typed_array(self, _: TypedArrayType, n: usize, b: &[u8]) -> Value {
        assert_eq!(n, b.len());
        active(|e| {
            let bs = v8::ArrayBuffer::new_backing_store_from_vec(b.to_vec()).make_shared();
            let buf = v8::ArrayBuffer::with_backing_store(e.scope, &bs);
            e.put(v8::Uint8Array::new(e.scope, buf, 0, n).unwrap())
        })
    }
    pub fn str(self, s: &str) -> Value {
        active(|e| e.put(e.string(s)))
    }
    pub fn json(self, s: &str) -> Value {
        active(|e| e.put(v8::json::parse(e.scope, e.string(s)).unwrap()))
    }
    pub fn num(self, n: f64) -> Value {
        active(|e| e.put(v8::Number::new(e.scope, n)))
    }
    pub fn null(self) -> Value {
        active(|e| e.put(v8::null(e.scope)))
    }
    pub fn undefined(self) -> Value {
        Value::default()
    }
    pub fn gc(self) {
        active(|e| e.callbacks.collect.set(true));
    }
}
impl Value {
    pub fn set(self, _: Ctx, key: &str, v: Value) {
        active(|e| {
            let obj = e.get(self).to_object(e.scope).unwrap();
            assert_eq!(obj.set(e.scope, e.string(key).into(), e.get(v)), Some(true));
        })
    }
    pub fn get(self, _: Ctx, key: &str) -> Value {
        active(|e| {
            e.get(self)
                .to_object(e.scope)
                .and_then(|o| o.get(e.scope, e.string(key).into()))
                .map(|v| e.put(v))
                .unwrap_or_default()
        })
    }
    pub fn at(self, _: Ctx, i: u32) -> Value {
        active(|e| {
            e.get(self)
                .to_object(e.scope)
                .and_then(|o| o.get_index(e.scope, i))
                .map(|v| e.put(v))
                .unwrap_or_default()
        })
    }
    pub fn len(self, c: Ctx) -> u32 {
        self.get(c, "length").to_u32(c)
    }
    pub fn is_object(self, _: Ctx) -> bool {
        active(|e| e.get(self).is_object())
    }
    pub fn is_function(self, _: Ctx) -> bool {
        active(|e| e.get(self).is_function())
    }
    pub fn is_nullish(self, _: Ctx) -> bool {
        active(|e| e.get(self).is_null_or_undefined())
    }
    pub fn is_array(self, _: Ctx) -> bool {
        active(|e| e.get(self).is_array())
    }
    pub fn to_bool(self, _: Ctx) -> bool {
        active(|e| e.get(self).boolean_value(e.scope))
    }
    pub fn to_num(self, _: Ctx) -> f64 {
        active(|e| e.get(self).number_value(e.scope).unwrap_or(f64::NAN))
    }
    pub fn to_u32(self, _: Ctx) -> u32 {
        active(|e| e.get(self).uint32_value(e.scope).unwrap_or(0))
    }
    pub fn to_i32(self, _: Ctx) -> i32 {
        active(|e| e.get(self).int32_value(e.scope).unwrap_or(0))
    }
    pub fn to_string(self, _: Ctx) -> String {
        active(|e| e.get(self).to_rust_string_lossy(e.scope))
    }
    // Capture the bounds once. JS can mutate the view on subsequent calls.
    pub fn bytes(self, _: Ctx) -> Option<Buffer> {
        active(|e| {
            let v = e.get(self);
            let (buffer, off, len) = if let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(v)
            {
                (
                    view.buffer(e.scope)?,
                    view.byte_offset(),
                    view.byte_length(),
                )
            } else {
                let buf = v8::Local::<v8::ArrayBuffer>::try_from(v).ok()?;
                (buf, 0, buf.byte_length())
            };
            if buffer.was_detached() || off.checked_add(len)? > buffer.byte_length() {
                return None;
            }
            let backing = buffer.get_backing_store();
            if backing.is_shared() || backing.is_resizable_by_user_javascript() {
                return None;
            }
            if off.checked_add(len)? > backing.byte_length() {
                return None;
            }
            Some(Buffer {
                backing,
                off,
                len,
                snapshot: std::cell::OnceCell::new(),
                _local: PhantomData,
            })
        })
    }
}
/// A read takes an owned snapshot on first access. Random writes go directly
/// to the view and cannot alias a Rust slice held by an upload.
pub struct Buffer {
    backing: v8::SharedRef<v8::BackingStore>,
    off: usize,
    len: usize,
    snapshot: std::cell::OnceCell<Vec<u8>>,
    _local: PhantomData<Rc<()>>,
}
impl Buffer {
    pub fn fill_random(&self, mut next: impl FnMut() -> u8) {
        for x in &self.backing[self.off..self.off + self.len] {
            x.set(next())
        }
    }
}
impl std::ops::Deref for Buffer {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        self.snapshot.get_or_init(|| {
            self.backing[self.off..self.off + self.len]
                .iter()
                .map(Cell::get)
                .collect()
        })
    }
}
