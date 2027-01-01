//! C ABI for embedding the Rust hot paths in C/C++/other hosts.
//! Header: `native/rust/nova_engine_ffi.h`. All functions are null-safe:
//! null pointers yield the documented failure value instead of crashing.
use std::os::raw::{c_char, c_double, c_int, c_uchar};
use std::slice;

/// Caller-owned EWMA state (one per series). Zero-initialize, then set
/// `mean` via the first `nova_ewma_observe` call with `count == 0`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct NovaEwma {
    pub mean: c_double,
    pub variance: c_double,
    pub count: u64,
}

/// Observe `value`; returns 1 if anomaly, 0 if not, -1 on null state.
/// `z_score_out` may be null. Verdict computed before folding the value in,
/// same as `BaselineAnomaly::observe`.
#[no_mangle]
pub extern "C" fn nova_ewma_observe(
    state: *mut NovaEwma,
    value: c_double,
    alpha: c_double,
    warmup: u64,
    z_threshold: c_double,
    z_score_out: *mut c_double,
) -> c_int {
    if state.is_null() {
        return -1;
    }
    let s = unsafe { &mut *state };
    if s.count == 0 {
        s.mean = value;
        s.variance = 0.0;
    }
    let std_dev = s.variance.sqrt();
    let z = if std_dev > 0.0 { (value - s.mean).abs() / std_dev } else { 0.0 };
    if !z_score_out.is_null() {
        unsafe { *z_score_out = z };
    }
    let anomaly = s.count >= warmup && z >= z_threshold;
    let delta = value - s.mean;
    s.mean += alpha * delta;
    s.variance = (1.0 - alpha) * (s.variance + alpha * delta * delta);
    s.count += 1;
    anomaly as c_int
}

/// Constant-time compare. Returns 1 if equal, 0 otherwise (incl. null/length
/// mismatch).
#[no_mangle]
pub extern "C" fn nova_timing_safe_equal(a: *const c_uchar, b: *const c_uchar, len: usize) -> c_int {
    if a.is_null() || b.is_null() {
        return 0;
    }
    let (sa, sb) = unsafe { (slice::from_raw_parts(a, len), slice::from_raw_parts(b, len)) };
    crate::security::timing_safe_equal(sa, sb) as c_int
}

/// Severity routing: returns 1 for AI tier, 0 for human tier.
/// AI handles severity <= ai_max (default rule 6) when confidence >= min.
#[no_mangle]
pub extern "C" fn nova_severity_route_ai(severity: c_double, confidence: c_double, ai_max: c_double, min_confidence: c_double) -> c_int {
    if !severity.is_finite() || severity > ai_max || confidence < min_confidence {
        0
    } else {
        1
    }
}

/// Engine version string (static, do not free).
#[no_mangle]
pub extern "C" fn nova_engine_version() -> *const c_char {
    b"0.3.16\0".as_ptr() as *const c_char
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ffi_ewma_and_null_safety() {
        assert_eq!(nova_ewma_observe(std::ptr::null_mut(), 1.0, 0.1, 20, 3.0, std::ptr::null_mut()), -1);
        let mut s = NovaEwma { mean: 0.0, variance: 0.0, count: 0 };
        for i in 0..30 {
            assert_eq!(nova_ewma_observe(&mut s, 50.0 + (i % 3) as f64, 0.1, 20, 3.0, std::ptr::null_mut()), 0);
        }
        let mut z = 0.0;
        assert_eq!(nova_ewma_observe(&mut s, 500.0, 0.1, 20, 3.0, &mut z), 1);
        assert!(z >= 3.0);
    }

    #[test]
    fn ffi_compare_route_version() {
        assert_eq!(nova_timing_safe_equal(b"abc".as_ptr(), b"abc".as_ptr(), 3), 1);
        assert_eq!(nova_timing_safe_equal(b"abc".as_ptr(), b"abd".as_ptr(), 3), 0);
        assert_eq!(nova_timing_safe_equal(std::ptr::null(), b"abc".as_ptr(), 3), 0);
        assert_eq!(nova_severity_route_ai(6.0, 0.9, 6.0, 0.6), 1);
        assert_eq!(nova_severity_route_ai(7.0, 1.0, 6.0, 0.6), 0);
        assert_eq!(nova_severity_route_ai(3.0, 0.5, 6.0, 0.6), 0);
        let v = unsafe { std::ffi::CStr::from_ptr(nova_engine_version()) };
        assert_eq!(v.to_str().unwrap(), crate::NOVA_ENGINE_VERSION);
    }
}
