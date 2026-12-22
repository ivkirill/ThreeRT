use jsc::{Context, TypedArrayType};

#[test]
fn page_and_bridge() {
    // Drop each isolate before creating the next one, as on device recovery.
    for _ in 0..2 {
        let cx = Context::new("probe");
        let c = cx.ctx();
        cx.scope(|| {
            let eval = |js| c.eval(js, "bridge.js").unwrap();
            let globals = eval("[typeof process,typeof Buffer,typeof require,typeof seen].join()");
            assert_eq!(
                globals.to_string(c),
                "undefined,undefined,undefined,undefined"
            );
            let copy = c.function(|c, _, args| {
                let bytes = args[0].bytes(c).ok_or("unsupported buffer")?;
                Ok(c.typed_array(TypedArrayType::Uint8, bytes.len(), &bytes))
            });
            c.global().set(c, "copy", copy);
            let result = eval(
                r#"
                let a = new Uint8Array([0,2,3,4]);
                let b = copy(a.subarray(1,3));
                a[1] = 7;
                Promise.resolve().then(() => globalThis.seen = 1);
                b.join()
            "#,
            );
            assert_eq!(result.to_string(c), "2,3");
            let error = eval("try { copy(null) } catch (e) { e.message }");
            assert_eq!(error.to_string(c), "unsupported buffer");
            assert_eq!(eval("copy(a.buffer).join()").to_string(c), "0,7,3,4");
            assert_eq!(eval("copy(a.subarray(2,2)).length").to_i32(c), 0);
            let view = eval("a.subarray(1,3)").bytes(c).unwrap();
            let bytes = &*view;
            c.gc();
            view.fill_random(|| 9);
            assert_eq!(bytes, &[7, 3]);
            assert_eq!(eval("a.join()").to_string(c), "0,9,9,4");
            assert!(
                eval("new ArrayBuffer(4,{maxByteLength:8})")
                    .bytes(c)
                    .is_none()
            );
            assert!(
                eval("let tmp = new ArrayBuffer(4); tmp.transfer(); tmp")
                    .bytes(c)
                    .is_none()
            );
            assert!(
                eval("new Uint8Array(new SharedArrayBuffer(4))")
                    .bytes(c)
                    .is_none()
            );
            assert_eq!(eval("typeof WebAssembly.Module").to_string(c), "function");
        });
        cx.scope(|| {
            let eval = |js| c.eval(js, "locale.js").unwrap();
            assert_eq!(eval("seen").to_i32(c), 1);
            for (locale,expected) in [("ru-RU","1,5"), ("en-US","1.5")] {
                let js = format!("new Intl.NumberFormat('{locale}').format(1.5)");
                assert_eq!(c.eval(&js,"locale.js").unwrap().to_string(c),expected);
            }
            assert_eq!(eval("new Intl.DateTimeFormat('ru-RU',{month:'long',timeZone:'UTC'}).format(Date.UTC(2026,11,21))").to_string(c),"декабрь");
            assert_eq!(eval("['е','ж','ё'].sort(new Intl.Collator('ru').compare).join('')").to_string(c), "еёж");
        });
    }
}
