//! Security primitives — mirrors `src/security.ts` (rate limiter, redaction,
//! constant-time compare). Hand-rolled scanner, no regex dependency; the
//! three passes below mirror the three TypeScript regexes in the same order.
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

#[derive(Debug, Clone, Copy)]
struct Bucket {
    tokens: f64,
    updated_at_ms: i64,
}

/// Token-bucket rate limiter per key (IP, tenant, API key, enrollment token…).
/// Strictly bounded: the map never exceeds max_keys. Eviction can never reset
/// a client's quota: when full, only a bucket that has fully refilled by now
/// may be evicted (recreating it later yields the same full bucket). If none
/// is fully refilled, a NEW key is denied (fail-closed) instead of evicting a
/// depleted bucket — a fresh-key flood cannot flush a victim's spent quota
/// back to full. Existing keys are never denied by the bound. Trade-off:
/// under a sustained fresh-key flood, legitimate new keys are denied until
/// some bucket fully refills; size max_keys for the real key population.
/// Mirrors the TypeScript and Go limiters.
#[derive(Debug, Clone)]
pub struct RateLimiter {
    buckets: HashMap<String, Bucket>,
    capacity: f64,
    refill_per_second: f64,
    max_keys: usize,
    /// Earliest time any bucket could become fully refilled, cached after a
    /// full-map scan found none evictable, so a fresh-key flood is denied in
    /// O(1) instead of rescanning per key. Existing-key spends only push real
    /// refill times later, so this stays a safe lower bound.
    blocked_until_ms: i64,
}

impl RateLimiter {
    pub fn new(capacity: f64, refill_per_second: f64) -> Self {
        Self::with_max_keys(capacity, refill_per_second, 100_000)
    }

    pub fn with_max_keys(capacity: f64, refill_per_second: f64, max_keys: usize) -> Self {
        Self { buckets: HashMap::new(), capacity, refill_per_second, max_keys: max_keys.max(1), blocked_until_ms: 0 }
    }

    /// Returns true if allowed (consumes `cost` tokens). Uses wall clock.
    pub fn allow(&mut self, key: &str) -> bool {
        self.allow_at(key, 1.0, now_ms())
    }

    /// Deterministic-clock variant (tests, replay, agents with own clock).
    pub fn allow_at(&mut self, key: &str, cost: f64, now_ms: i64) -> bool {
        if !cost.is_finite() || cost <= 0.0 || !self.capacity.is_finite() || self.capacity <= 0.0
            || !self.refill_per_second.is_finite() || self.refill_per_second < 0.0 { return false; }
        // Single hash lookup on the hot path; allocation only for new keys.
        if let Some(b) = self.buckets.get_mut(key) {
            return Self::step(b, self.capacity, self.refill_per_second, cost, now_ms);
        }
        if self.buckets.len() >= self.max_keys && !self.evict_fully_refilled(now_ms) {
            return false; // fail-closed: never reset a depleted bucket's quota
        }
        let mut b = Bucket { tokens: self.capacity, updated_at_ms: now_ms };
        let allowed = Self::step(&mut b, self.capacity, self.refill_per_second, cost, now_ms);
        self.buckets.insert(key.to_owned(), b);
        allowed
    }

    fn step(b: &mut Bucket, capacity: f64, refill_per_second: f64, cost: f64, now_ms: i64) -> bool {
        let elapsed_s = (now_ms - b.updated_at_ms) as f64 / 1000.0;
        if elapsed_s > 0.0 {
            b.tokens = (b.tokens + elapsed_s * refill_per_second).min(capacity);
            b.updated_at_ms = now_ms;
        }
        if b.tokens >= cost {
            b.tokens -= cost;
            true
        } else {
            false
        }
    }

    pub fn retry_after_ms(&self, key: &str, cost: f64) -> i64 {
        match self.buckets.get(key) {
            None => 0,
            Some(b) => {
                let deficit = cost - b.tokens;
                if deficit <= 0.0 {
                    0
                } else {
                    ((deficit / self.refill_per_second) * 1000.0).ceil() as i64
                }
            }
        }
    }

    /// Evict one fully-refilled bucket (least-recently-updated first).
    /// Returns false when none is evictable — the caller then denies the new
    /// key rather than resetting anyone's quota.
    fn evict_fully_refilled(&mut self, now_ms: i64) -> bool {
        if now_ms < self.blocked_until_ms {
            return false;
        }
        let mut earliest = i64::MAX;
        let mut victim: Option<(String, i64)> = None;
        for (k, b) in &self.buckets {
            let refilled = b.tokens
                + ((now_ms - b.updated_at_ms).max(0) as f64 / 1000.0) * self.refill_per_second;
            if refilled >= self.capacity - 1e-9 {
                if victim.as_ref().map_or(true, |(_, at)| b.updated_at_ms < *at) {
                    victim = Some((k.clone(), b.updated_at_ms));
                }
            } else if self.refill_per_second > 0.0 {
                let ready = b.updated_at_ms as f64
                    + ((self.capacity - b.tokens) / self.refill_per_second) * 1000.0;
                earliest = earliest.min(ready.ceil() as i64);
            }
        }
        match victim {
            Some((k, _)) => {
                self.buckets.remove(&k);
                self.blocked_until_ms = 0;
                true
            }
            None => {
                self.blocked_until_ms = earliest; // i64::MAX when refill is 0
                false
            }
        }
    }

    pub fn size(&self) -> usize {
        self.buckets.len()
    }
}

/// Constant-time byte comparison (tokens, signatures). Length mismatch = false
/// (same contract as the TypeScript version; length itself is not secret here).
pub fn timing_safe_equal(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    std::hint::black_box(diff) == 0
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn boundary_before(bytes: &[u8], i: usize) -> bool {
    i == 0 || !is_word(bytes[i - 1])
}

/// Case-insensitive ASCII prefix match at `i`; returns end index.
fn match_ci(bytes: &[u8], i: usize, pat: &str) -> Option<usize> {
    let p = pat.as_bytes();
    if i + p.len() > bytes.len() {
        return None;
    }
    for j in 0..p.len() {
        if !bytes[i + j].eq_ignore_ascii_case(&p[j]) {
            return None;
        }
    }
    Some(i + p.len())
}

/// Pass 1: `\bBearer\s+[A-Za-z0-9._~+/=-]+` -> `[REDACTED]`
fn redact_bearer(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let mut copied = 0;
    while i < bytes.len() {
        if boundary_before(bytes, i) {
            if let Some(mut j) = match_ci(bytes, i, "Bearer").filter(|_| {
                // TS regex is case-sensitive for "Bearer".
                &bytes[i..i + 6] == b"Bearer"
            }) {
                let ws_start = j;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j > ws_start {
                    let tok_start = j;
                    while j < bytes.len()
                        && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-'))
                    {
                        j += 1;
                    }
                    if j > tok_start {
                        out.push_str(&text[copied..i]);
                        out.push_str("[REDACTED]");
                        i = j;
                        copied = j;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    out.push_str(&text[copied..]);
    out
}

const SECRET_KEYS: [&str; 7] = ["password", "passwd", "secret", "token", "authorization", "cookie", "api"];

/// Pass 2: `\b(password|passwd|secret|token|api[_-]?key|authorization|cookie)\b\s*[:=]\s*\S+`
/// -> `<key>=[REDACTED]` (key text up to the separator, as in TS).
fn redact_key_values(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let mut copied = 0;
    while i < bytes.len() {
        if boundary_before(bytes, i) && bytes[i].is_ascii_alphabetic() {
            if let Some((key_end, sep_idx, val_end)) = match_key_value(bytes, i) {
                let _ = key_end;
                out.push_str(&text[copied..sep_idx]);
                out.push_str("=[REDACTED]");
                i = val_end;
                copied = val_end;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&text[copied..]);
    out
}

fn match_key_value(bytes: &[u8], i: usize) -> Option<(usize, usize, usize)> {
    // Try longest keys first so "password" wins over any shorter prefix.
    let mut key_end = None;
    for key in ["authorization", "password", "passwd", "secret", "cookie", "token"] {
        if let Some(end) = match_ci(bytes, i, key) {
            // \b after the key: next char must not be a word char.
            if end >= bytes.len() || !is_word(bytes[end]) {
                key_end = Some(end);
                break;
            }
        }
    }
    if key_end.is_none() {
        // api[_-]?key
        if let Some(mut end) = match_ci(bytes, i, "api") {
            if end < bytes.len() && (bytes[end] == b'_' || bytes[end] == b'-') {
                end += 1;
            }
            if let Some(end2) = match_ci(bytes, end, "key") {
                if end2 >= bytes.len() || !is_word(bytes[end2]) {
                    key_end = Some(end2);
                }
            }
        }
    }
    let _ = SECRET_KEYS;
    let mut j = key_end?;
    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
        j += 1;
    }
    if j >= bytes.len() || (bytes[j] != b':' && bytes[j] != b'=') {
        return None;
    }
    let sep_idx = j;
    j += 1;
    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
        j += 1;
    }
    let val_start = j;
    while j < bytes.len() && !bytes[j].is_ascii_whitespace() {
        j += 1;
    }
    if j == val_start {
        return None;
    }
    Some((key_end.unwrap(), sep_idx, j))
}

const TOKEN_PREFIXES: [&str; 6] = ["github_pat", "xoxb", "xoxa", "xoxp", "xoxr", "xoxs"];
const SHORT_PREFIXES: [&str; 3] = ["ghp", "sk", "pk"];

/// Pass 3: `\b(sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b` -> `[REDACTED]`
fn redact_prefixed_tokens(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let mut copied = 0;
    while i < bytes.len() {
        if boundary_before(bytes, i) && bytes[i].is_ascii_alphabetic() {
            if let Some(end) = match_prefixed_token(bytes, i) {
                out.push_str(&text[copied..i]);
                out.push_str("[REDACTED]");
                i = end;
                copied = end;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&text[copied..]);
    out
}

fn match_prefixed_token(bytes: &[u8], i: usize) -> Option<usize> {
    let mut prefix_end = None;
    for p in TOKEN_PREFIXES.iter().chain(SHORT_PREFIXES.iter()) {
        // TS pattern is case-sensitive here.
        if i + p.len() <= bytes.len() && &bytes[i..i + p.len()] == p.as_bytes() {
            prefix_end = Some(i + p.len());
            break;
        }
    }
    let mut j = prefix_end?;
    if j >= bytes.len() || (bytes[j] != b'-' && bytes[j] != b'_') {
        return None;
    }
    j += 1;
    let body_start = j;
    while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_' || bytes[j] == b'-') {
        j += 1;
    }
    // Trailing \b: match cannot end on '-'; backtrack over trailing dashes.
    let mut end = j;
    while end > body_start && bytes[end - 1] == b'-' {
        end -= 1;
    }
    if end - body_start >= 8 {
        Some(end)
    } else {
        None
    }
}

/// Redact obvious secrets from log lines / error messages before they leave
/// the process. Mirrors the TypeScript `redactSecrets` patterns and order.
pub fn redact_secrets(text: &str) -> String {
    redact_prefixed_tokens(&redact_key_values(&redact_bearer(text)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_limiter_allows_then_blocks_then_refills() {
        let mut rl = RateLimiter::new(3.0, 1.0); // 3 burst, 1/sec
        assert!(rl.allow_at("k", 1.0, 0));
        assert!(rl.allow_at("k", 1.0, 0));
        assert!(rl.allow_at("k", 1.0, 0));
        assert!(!rl.allow_at("k", 1.0, 0));
        assert_eq!(rl.retry_after_ms("k", 1.0), 1000);
        assert!(rl.allow_at("k", 1.0, 1000)); // one token refilled
        assert!(rl.allow_at("other", 1.0, 1000)); // keys independent
    }

    #[test]
    fn rate_limiter_is_strictly_bounded() {
        let mut rl = RateLimiter::with_max_keys(1.0, 1.0, 4);
        for i in 0..100 {
            rl.allow_at(&format!("key{i}"), 1.0, i as i64);
            assert!(rl.size() <= 4, "size {} exceeded bound", rl.size());
        }
    }

    #[test]
    fn rate_limiter_eviction_never_resets_quota_fail_closed() {
        // refill 0: spent buckets never refill, so none is ever evictable.
        let mut rl = RateLimiter::with_max_keys(1.0, 0.0, 2);
        assert!(rl.allow_at("victim", 1.0, 0));
        assert!(!rl.allow_at("victim", 1.0, 0));
        assert!(rl.allow_at("other", 1.0, 0)); // map full, both depleted
        for i in 0..100 {
            assert!(!rl.allow_at(&format!("flood{i}"), 1.0, 0), "new key must fail closed");
        }
        assert_eq!(rl.size(), 2);
        assert!(!rl.allow_at("victim", 1.0, 0), "victim quota must not reset");
        assert!(!rl.allow_at("other", 1.0, 0));
    }

    #[test]
    fn rate_limiter_evicts_only_fully_refilled() {
        // Full (unspent) bucket may be evicted; spent one may not.
        let mut rl = RateLimiter::with_max_keys(1.0, 0.0, 2);
        assert!(!rl.allow_at("full", 2.0, 0)); // cost > capacity: bucket stays full
        assert!(rl.allow_at("victim", 1.0, 0));
        assert!(rl.allow_at("new", 1.0, 0)); // evicts the full bucket
        assert_eq!(rl.size(), 2);
        assert!(!rl.allow_at("victim", 1.0, 0));

        // Spent bucket evictable only after fully refilling (1 token at 1/s).
        let mut rl2 = RateLimiter::with_max_keys(1.0, 1.0, 1);
        assert!(rl2.allow_at("victim", 1.0, 0));
        assert!(!rl2.allow_at("new", 1.0, 0)); // not refilled: fail-closed
        assert!(!rl2.allow_at("victim", 1.0, 0)); // not reset
        assert!(!rl2.allow_at("new", 1.0, 999)); // still not full
        assert!(rl2.allow_at("new", 1.0, 1000)); // fully refilled: evictable
        assert_eq!(rl2.size(), 1);
        assert!(!rl2.allow_at("victim", 1.0, 1000)); // new bucket depleted
    }

    #[test]
    fn rate_limiter_invalid_cost_never_mints_tokens() {
        let mut rl = RateLimiter::new(1.0, 0.0);
        assert!(!rl.allow_at("k", -100.0, 0));
        assert!(!rl.allow_at("k", f64::NAN, 0));
        assert!(rl.allow_at("k", 1.0, 0));
        assert!(!rl.allow_at("k", 1.0, 0));
    }

    #[test]
    fn timing_safe_equal_cases() {
        assert!(timing_safe_equal(b"abc", b"abc"));
        assert!(!timing_safe_equal(b"abc", b"abd"));
        assert!(!timing_safe_equal(b"abc", b"abcd"));
        assert!(timing_safe_equal(b"", b""));
    }

    #[test]
    fn redact_bearer_and_key_values() {
        // Same as TS: Bearer pass first, then authorization= pass folds it.
        assert_eq!(redact_secrets("Authorization: Bearer abc.def-123"), "Authorization=[REDACTED]");
        assert_eq!(redact_secrets("auth Bearer abc.def-123 ok"), "auth [REDACTED] ok");
        assert_eq!(redact_secrets("login failed password=hunter2 user=bob"), "login failed password=[REDACTED] user=bob");
        assert_eq!(redact_secrets("api_key: xyz123"), "api_key=[REDACTED]");
        assert_eq!(redact_secrets("API-KEY=xyz123"), "API-KEY=[REDACTED]");
        assert_eq!(redact_secrets("token = abc"), "token =[REDACTED]"); // TS quirk preserved
        assert_eq!(redact_secrets("cookie: session=abc"), "cookie=[REDACTED]");
    }

    #[test]
    fn redact_prefixed_tokens() {
        assert_eq!(redact_secrets("key sk-12345678abcd end"), "key [REDACTED] end");
        assert_eq!(redact_secrets("ghp_12345678"), "[REDACTED]");
        assert_eq!(redact_secrets("github_pat_12345678"), "[REDACTED]");
        assert_eq!(redact_secrets("xoxb-12345678"), "[REDACTED]");
        assert_eq!(redact_secrets("sk-short"), "sk-short"); // <8 body chars: untouched
    }

    #[test]
    fn redact_leaves_normal_text_alone() {
        let s = "device-01 enrolled ok, severity 3, tokens=5 remaining";
        // "tokens" is not the key "token" (\b), so nothing redacted.
        assert_eq!(redact_secrets(s), s);
        assert_eq!(redact_secrets(""), "");
    }
}
