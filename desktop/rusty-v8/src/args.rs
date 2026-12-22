use jsc::{Ctx, Value};
pub fn calibrate(_: Ctx, _: bool) -> bool {
    false
}
pub fn num(c: Ctx, v: Value) -> f64 {
    v.to_num(c)
}
pub fn truthy(c: Ctx, v: Value) -> bool {
    v.to_bool(c)
}
pub fn is_nullish(c: Ctx, v: Value) -> bool {
    v.is_nullish(c)
}
pub fn view(c: Ctx, v: Value) -> Option<jsc::Buffer> {
    v.bytes(c)
}
pub fn int_val(c: Ctx, n: i32) -> Value {
    c.num(n as f64)
}
pub fn num_val(c: Ctx, n: f64) -> Value {
    c.num(n)
}
pub fn undef(c: Ctx) -> Value {
    c.undefined()
}
pub fn null(c: Ctx) -> Value {
    c.null()
}
