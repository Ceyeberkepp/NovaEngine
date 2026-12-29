//! Nova Security Engine — Rust port (Gustavo 2026-12-29). Semantics mirror
//! `src/security-engine.ts` / Go `security_engine.go`: bounded fail-closed
//! lockout, audit hash chain, IOC matching (domain/hash/ip), hash +
//! literal byte-pattern scanning. Zero dependencies, so SHA-256 is
//! implemented here (FIPS 180-4, test-vector verified below) rather than
//! pulled from a crate. Real vs seam: threat-intel feeds, YARA engine and
//! signature databases are host-loaded; no invented indicators/signatures.

use std::collections::{HashMap, HashSet};

use crate::security::{redact_secrets, timing_safe_equal};

// ------------------------------------------------------------- SHA-256

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// SHA-256 (FIPS 180-4). Zero-dependency by design; verified against the
/// standard "abc" / empty test vectors in the tests below.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = [0u8; 32];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    sha256(data).iter().map(|b| format!("{:02x}", b)).collect()
}

// --------------------------------------------------------------- lockout

#[derive(Debug, Clone, Copy)]
pub struct LockoutOptions {
    pub max_failures: i64,
    pub base_lock_ms: i64,
    pub max_lock_ms: i64,
    pub failure_window_ms: i64,
    pub max_keys: usize,
}

impl Default for LockoutOptions {
    fn default() -> Self {
        Self { max_failures: 5, base_lock_ms: 60_000, max_lock_ms: 3_600_000, failure_window_ms: 900_000, max_keys: 100_000 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockoutState {
    pub locked: bool,
    pub retry_after_ms: i64,
    pub failures: i64,
}

#[derive(Default)]
struct LockoutEntry {
    failures: i64,
    locked_until_ms: i64,
    last_failure_ms: i64,
    lock_episodes: u32,
}

/// Bounded, fail-closed lockout with exponential backoff (see TS/Go docs).
pub struct LockoutGuard {
    entries: HashMap<String, LockoutEntry>,
    opts: LockoutOptions,
}

impl LockoutGuard {
    pub fn new(mut opts: LockoutOptions) -> Self {
        if opts.max_failures <= 0 {
            opts.max_failures = 5;
        }
        if opts.base_lock_ms <= 0 {
            opts.base_lock_ms = 60_000;
        }
        if opts.max_lock_ms < opts.base_lock_ms {
            opts.max_lock_ms = 3_600_000.max(opts.base_lock_ms);
        }
        if opts.failure_window_ms <= 0 {
            opts.failure_window_ms = 900_000;
        }
        if opts.max_keys == 0 {
            opts.max_keys = 100_000;
        }
        Self { entries: HashMap::new(), opts }
    }
    fn effective_failures(&self, e: &LockoutEntry, now_ms: i64) -> i64 {
        if e.locked_until_ms > now_ms {
            return e.failures;
        }
        if now_ms - e.last_failure_ms > self.opts.failure_window_ms {
            0
        } else {
            e.failures
        }
    }
    pub fn check(&self, key: &str, now_ms: i64) -> LockoutState {
        match self.entries.get(key) {
            None => LockoutState { locked: false, retry_after_ms: 0, failures: 0 },
            Some(e) if e.locked_until_ms > now_ms => LockoutState {
                locked: true,
                retry_after_ms: e.locked_until_ms - now_ms,
                failures: e.failures,
            },
            Some(e) => LockoutState { locked: false, retry_after_ms: 0, failures: self.effective_failures(e, now_ms) },
        }
    }
    pub fn record_failure(&mut self, key: &str, now_ms: i64) -> LockoutState {
        if !self.entries.contains_key(key) {
            if self.entries.len() >= self.opts.max_keys && !self.evict_aged_out(now_ms) {
                return LockoutState { locked: true, retry_after_ms: self.opts.base_lock_ms, failures: self.opts.max_failures };
            }
            self.entries.insert(key.to_string(), LockoutEntry::default());
        }
        let opts = self.opts;
        let e = self.entries.get_mut(key).unwrap();
        if e.locked_until_ms > now_ms {
            return LockoutState { locked: true, retry_after_ms: e.locked_until_ms - now_ms, failures: e.failures };
        }
        let aged = now_ms - e.last_failure_ms > opts.failure_window_ms;
        e.failures = if aged { 1 } else { e.failures + 1 };
        e.last_failure_ms = now_ms;
        if e.failures >= opts.max_failures {
            let lock_ms = opts
                .base_lock_ms
                .checked_shl(e.lock_episodes)
                .unwrap_or(opts.max_lock_ms)
                .min(opts.max_lock_ms);
            e.locked_until_ms = now_ms + lock_ms;
            e.lock_episodes += 1;
            return LockoutState { locked: true, retry_after_ms: lock_ms, failures: e.failures };
        }
        LockoutState { locked: false, retry_after_ms: 0, failures: e.failures }
    }
    pub fn record_success(&mut self, key: &str) {
        self.entries.remove(key);
    }
    pub fn size(&self) -> usize {
        self.entries.len()
    }
    fn evict_aged_out(&mut self, now_ms: i64) -> bool {
        let window = self.opts.failure_window_ms;
        let victim = self
            .entries
            .iter()
            .find(|(_, e)| e.locked_until_ms <= now_ms && now_ms - e.last_failure_ms > window)
            .map(|(k, _)| k.clone());
        match victim {
            Some(k) => {
                self.entries.remove(&k);
                true
            }
            None => false,
        }
    }
}

// ------------------------------------------------------------ audit chain

pub const AUDIT_GENESIS_HASH: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditEntry {
    pub seq: i64,
    pub ts_ms: i64,
    pub actor: String,
    pub action: String,
    pub details: String,
    pub prev_hash: String,
    pub hash: String,
}

pub fn audit_entry_hash(seq: i64, ts_ms: i64, actor: &str, action: &str, details: &str, prev_hash: &str) -> String {
    sha256_hex(format!("{}|{}|{}|{}|{}|{}", prev_hash, seq, ts_ms, actor, action, details).as_bytes())
}

pub fn verify_audit_chain(entries: &[AuditEntry], anchor_hash: &str) -> bool {
    let mut prev = anchor_hash.to_string();
    let mut last_seq: Option<i64> = None;
    for e in entries {
        if e.prev_hash != prev {
            return false;
        }
        if let Some(ls) = last_seq {
            if e.seq != ls + 1 {
                return false;
            }
        }
        if audit_entry_hash(e.seq, e.ts_ms, &e.actor, &e.action, &e.details, &e.prev_hash) != e.hash {
            return false;
        }
        prev = e.hash.clone();
        last_seq = Some(e.seq);
    }
    true
}

/// Append-only tamper-evident audit chain; bounded retention with anchor.
pub struct AuditHashChain {
    retained: Vec<AuditEntry>,
    next_seq: i64,
    anchor_hash: String,
    last_hash: String,
    max_entries: usize,
}

impl AuditHashChain {
    pub fn new(max_entries: usize) -> Self {
        Self {
            retained: Vec::new(),
            next_seq: 1,
            anchor_hash: AUDIT_GENESIS_HASH.to_string(),
            last_hash: AUDIT_GENESIS_HASH.to_string(),
            max_entries: if max_entries == 0 { 10_000 } else { max_entries },
        }
    }
    pub fn append(&mut self, actor: &str, action: &str, details: &str, ts_ms: i64) -> AuditEntry {
        let clean = redact_secrets(details);
        let entry = AuditEntry {
            seq: self.next_seq,
            ts_ms,
            actor: actor.to_string(),
            action: action.to_string(),
            details: clean.clone(),
            prev_hash: self.last_hash.clone(),
            hash: audit_entry_hash(self.next_seq, ts_ms, actor, action, &clean, &self.last_hash),
        };
        self.next_seq += 1;
        self.last_hash = entry.hash.clone();
        self.retained.push(entry.clone());
        while self.retained.len() > self.max_entries {
            let dropped = self.retained.remove(0);
            self.anchor_hash = dropped.hash;
        }
        entry
    }
    pub fn entries(&self) -> &[AuditEntry] {
        &self.retained
    }
    pub fn anchor(&self) -> &str {
        &self.anchor_hash
    }
    pub fn verify(&self) -> bool {
        verify_audit_chain(&self.retained, &self.anchor_hash)
    }
}

// ------------------------------------------------------------------- IOC

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum IndicatorType {
    Sha256,
    Sha1,
    Md5,
    Domain,
    Ip,
    Url,
    Email,
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn valid_domain(v: &str) -> bool {
    if !v.contains('.') {
        return false;
    }
    v.split('.').all(|label| {
        !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    })
}

/// Normalize an indicator, or None if invalid for the type.
pub fn normalize_indicator(t: IndicatorType, raw: &str) -> Option<String> {
    let mut v = raw.trim().to_lowercase().replace("[.]", ".").replace("(dot)", ".");
    match t {
        IndicatorType::Sha256 => is_hex(&v, 64).then_some(v),
        IndicatorType::Sha1 => is_hex(&v, 40).then_some(v),
        IndicatorType::Md5 => is_hex(&v, 32).then_some(v),
        IndicatorType::Domain => {
            v = v
                .strip_prefix("https://")
                .or_else(|| v.strip_prefix("http://"))
                .unwrap_or(&v)
                .to_string();
            v = v.split('/').next().unwrap_or("").split(':').next().unwrap_or("").trim_end_matches('.').to_string();
            valid_domain(&v).then_some(v)
        }
        IndicatorType::Ip => {
            if v.contains('.') {
                let parts: Vec<&str> = v.split('.').collect();
                let ok = parts.len() == 4
                    && parts.iter().all(|p| {
                        p.parse::<u32>().map(|n| n <= 255 && n.to_string() == *p).unwrap_or(false)
                    });
                ok.then_some(v)
            } else if v.contains(':') && v.chars().all(|c| c.is_ascii_hexdigit() || c == ':') {
                Some(v)
            } else {
                None
            }
        }
        IndicatorType::Url => {
            let rest = v
                .strip_prefix("https://")
                .or_else(|| v.strip_prefix("http://"))
                .unwrap_or(&v)
                .to_string();
            let (host, path) = match rest.find('/') {
                Some(i) => (rest[..i].to_string(), rest[i..].to_string()),
                None => (rest, String::new()),
            };
            let host = host.split(':').next().unwrap_or("").trim_end_matches('.').to_string();
            if !valid_domain(&host) {
                return None;
            }
            Some(if path == "/" || path.is_empty() { host } else { format!("{}{}", host, path) })
        }
        IndicatorType::Email => {
            let ok = v.matches('@').count() == 1
                && !v.contains(char::is_whitespace)
                && v.split('@').nth(1).map(|d| d.contains('.')).unwrap_or(false);
            ok.then_some(v)
        }
    }
}

/// Bounded IOC matcher; domain indicators match subdomains, never reverse.
pub struct IocMatcher {
    sets: HashMap<IndicatorType, HashMap<String, String>>,
    total: usize,
    max: usize,
}

impl IocMatcher {
    pub fn new(max_indicators: usize) -> Self {
        Self { sets: HashMap::new(), total: 0, max: if max_indicators == 0 { 1_000_000 } else { max_indicators } }
    }
    pub fn add(&mut self, t: IndicatorType, value: &str, source: &str) -> bool {
        let norm = match normalize_indicator(t, value) {
            Some(n) => n,
            None => return false,
        };
        let set = self.sets.entry(t).or_default();
        if set.contains_key(&norm) {
            return true;
        }
        if self.total >= self.max {
            return false;
        }
        set.insert(norm, source.to_string());
        self.total += 1;
        true
    }
    /// Returns the matched (normalized) indicator value.
    pub fn match_indicator(&self, t: IndicatorType, value: &str) -> Option<String> {
        let norm = normalize_indicator(t, value)?;
        if let Some(set) = self.sets.get(&t) {
            if set.contains_key(&norm) {
                return Some(norm);
            }
        }
        if t == IndicatorType::Domain {
            return self.match_domain_parents(&norm);
        }
        if t == IndicatorType::Url {
            let host = norm.split('/').next().unwrap_or("");
            if let Some(set) = self.sets.get(&IndicatorType::Domain) {
                if set.contains_key(host) {
                    return Some(host.to_string());
                }
            }
            return self.match_domain_parents(host);
        }
        None
    }
    fn match_domain_parents(&self, domain: &str) -> Option<String> {
        let set = self.sets.get(&IndicatorType::Domain)?;
        let parts: Vec<&str> = domain.split('.').collect();
        for i in 1..parts.len().saturating_sub(1) {
            let parent = parts[i..].join(".");
            if set.contains_key(&parent) {
                return Some(parent);
            }
        }
        None
    }
    pub fn size(&self) -> usize {
        self.total
    }
}

// --------------------------------------------------------------- scanners

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanHit {
    pub scanner: String,
    pub signature_id: String,
    pub detail: String,
}

/// Default scan-size bound (v0.3.1): larger data is an error via
/// `scan_checked`, never a silent "clean".
pub const MAX_SCAN_BYTES: usize = 64 * 1024 * 1024;
fn valid_signature_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 256
}

/// Hash-signature scanner over a host-loaded SHA-256 set (bounded).
/// Duplicate rule (v0.3.1): same hash+id idempotent; same hash under a
/// different id refused; blank ids refused.
pub struct HashSignatureScanner {
    hashes: HashMap<String, String>,
    max: usize,
    pub max_scan_bytes: usize,
}

impl HashSignatureScanner {
    pub fn new(max_signatures: usize) -> Self {
        Self {
            hashes: HashMap::new(),
            max: if max_signatures == 0 { 5_000_000 } else { max_signatures },
            max_scan_bytes: MAX_SCAN_BYTES,
        }
    }
    pub fn add(&mut self, sha256_hex_value: &str, id: &str) -> bool {
        if !valid_signature_id(id) {
            return false;
        }
        match normalize_indicator(IndicatorType::Sha256, sha256_hex_value) {
            Some(norm) => {
                if let Some(existing) = self.hashes.get(&norm) {
                    return existing == id;
                }
                if self.hashes.len() >= self.max {
                    return false;
                }
                self.hashes.insert(norm, id.to_string());
                true
            }
            None => false,
        }
    }
    /// Checked scan: Err on oversize data (never reported clean).
    pub fn scan_checked(&self, data: &[u8]) -> Result<Vec<ScanHit>, String> {
        if data.len() > self.max_scan_bytes {
            return Err(format!(
                "nova-hash-signatures: {} bytes exceeds maxScanBytes {}",
                data.len(),
                self.max_scan_bytes
            ));
        }
        Ok(self.scan_inner(data))
    }
    /// Legacy infallible scan. On oversize data it returns no hits, which
    /// must NOT be read as clean — hosts use `scan_checked`.
    pub fn scan(&self, data: &[u8]) -> Vec<ScanHit> {
        self.scan_checked(data).unwrap_or_default()
    }
    fn scan_inner(&self, data: &[u8]) -> Vec<ScanHit> {
        let digest = sha256_hex(data);
        match self.hashes.get(&digest) {
            Some(id) => vec![ScanHit {
                scanner: "nova-hash-signatures".to_string(),
                signature_id: id.clone(),
                detail: format!("sha256 {}", digest),
            }],
            None => Vec::new(),
        }
    }
}

/// Literal byte-pattern scanner. NOT YARA (no rules/conditions); bounded.
pub struct BytePatternScanner {
    patterns: Vec<(String, Vec<u8>)>,
    by_id: HashMap<String, Vec<u8>>,
    by_bytes: HashSet<Vec<u8>>,
    max_patterns: usize,
    max_pattern_bytes: usize,
    pub max_scan_bytes: usize,
}

impl BytePatternScanner {
    pub fn new(max_patterns: usize, max_pattern_bytes: usize) -> Self {
        Self {
            patterns: Vec::new(),
            by_id: HashMap::new(),
            by_bytes: HashSet::new(),
            max_patterns: if max_patterns == 0 { 100_000 } else { max_patterns },
            max_pattern_bytes: if max_pattern_bytes == 0 { 4096 } else { max_pattern_bytes },
            max_scan_bytes: MAX_SCAN_BYTES,
        }
    }
    /// Same duplicate rule as the hash scanner; pattern bytes are copied.
    pub fn add(&mut self, id: &str, pattern: &[u8]) -> bool {
        if !valid_signature_id(id) || pattern.is_empty() || pattern.len() > self.max_pattern_bytes {
            return false;
        }
        if let Some(existing) = self.by_id.get(id) {
            return existing.as_slice() == pattern;
        }
        if self.by_bytes.contains(pattern) || self.patterns.len() >= self.max_patterns {
            return false;
        }
        let copied = pattern.to_vec();
        self.patterns.push((id.to_string(), copied.clone()));
        self.by_id.insert(id.to_string(), copied.clone());
        self.by_bytes.insert(copied);
        true
    }
    pub fn scan_checked(&self, data: &[u8]) -> Result<Vec<ScanHit>, String> {
        if data.len() > self.max_scan_bytes {
            return Err(format!(
                "nova-byte-patterns: {} bytes exceeds maxScanBytes {}",
                data.len(),
                self.max_scan_bytes
            ));
        }
        Ok(self.scan_inner(data))
    }
    /// Legacy infallible scan; oversize returns no hits — not "clean".
    /// Hosts use `scan_checked`.
    pub fn scan(&self, data: &[u8]) -> Vec<ScanHit> {
        self.scan_checked(data).unwrap_or_default()
    }
    fn scan_inner(&self, data: &[u8]) -> Vec<ScanHit> {
        let mut hits = Vec::new();
        for (id, pat) in &self.patterns {
            if data.len() >= pat.len() {
                if let Some(at) = data.windows(pat.len()).position(|w| w == pat.as_slice()) {
                    hits.push(ScanHit {
                        scanner: "nova-byte-patterns".to_string(),
                        signature_id: id.clone(),
                        detail: format!("pattern at offset {}", at),
                    });
                }
            }
        }
        hits
    }
}

/// Opaque-token hash/verify (store hash only; timing-safe compare).
pub fn hash_opaque_token(token: &str) -> String {
    sha256_hex(token.as_bytes())
}
pub fn verify_opaque_token(token: &str, stored_hash_hex: &str) -> bool {
    if token.is_empty() || !is_hex(&stored_hash_hex.to_lowercase(), 64) {
        return false;
    }
    timing_safe_equal(hash_opaque_token(token).as_bytes(), stored_hash_hex.to_lowercase().as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_vectors() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // Cross-language audit hash parity anchor (same string TS/Go hash).
        assert_eq!(
            audit_entry_hash(1, 1000, "op", "login", "ok", AUDIT_GENESIS_HASH),
            sha256_hex(format!("{}|1|1000|op|login|ok", AUDIT_GENESIS_HASH).as_bytes())
        );
    }

    #[test]
    fn lockout_and_audit() {
        let mut g = LockoutGuard::new(LockoutOptions {
            max_failures: 3,
            base_lock_ms: 1000,
            max_lock_ms: 10_000,
            failure_window_ms: 5000,
            max_keys: 2,
        });
        g.record_failure("a", 0);
        g.record_failure("a", 100);
        let third = g.record_failure("a", 200);
        assert!(third.locked && third.retry_after_ms == 1000);
        assert_eq!(g.record_failure("a", 1300).retry_after_ms, 2000);
        g.record_success("a");
        assert_eq!(g.check("a", 1400).failures, 0);
        // Bounded fail-closed.
        g.record_failure("victim", 0);
        g.record_failure("other", 0);
        assert!(g.record_failure("newkey", 100).locked);
        assert_eq!(g.check("victim", 100).failures, 1);

        let mut chain = AuditHashChain::new(3);
        chain.append("op", "login", "password=hunter2 ok", 1000);
        chain.append("op", "enroll", "device 1", 2000);
        chain.append("op", "remote.start", "session s1", 3000);
        chain.append("op", "remote.end", "session s1", 4000);
        assert!(chain.verify());
        assert!(!format!("{:?}", chain.entries()).contains("hunter2"));
        let mut tampered = chain.entries().to_vec();
        tampered[1].details = "forged".to_string();
        assert!(!verify_audit_chain(&tampered, chain.anchor()));
    }

    #[test]
    fn ioc_and_scanners() {
        assert_eq!(
            normalize_indicator(IndicatorType::Domain, "Evil[.]Example.COM."),
            Some("evil.example.com".to_string())
        );
        assert_eq!(normalize_indicator(IndicatorType::Ip, "010.0.0.1"), None);
        let mut ioc = IocMatcher::new(0);
        assert!(ioc.add(IndicatorType::Domain, "evil.example", "feed-a"));
        assert_eq!(
            ioc.match_indicator(IndicatorType::Domain, "cdn.evil.example"),
            Some("evil.example".to_string())
        );
        assert_eq!(ioc.match_indicator(IndicatorType::Domain, "example"), None);
        assert!(ioc.match_indicator(IndicatorType::Url, "https://cdn.evil.example/payload").is_some());

        let data = b"hello EVIL-PATTERN world";
        let mut hs = HashSignatureScanner::new(0);
        assert!(hs.add(&sha256_hex(data), "sig-1"));
        assert_eq!(hs.scan(data).len(), 1);
        assert!(hs.scan(b"fine").is_empty());
        let mut ps = BytePatternScanner::new(0, 0);
        assert!(ps.add("pat-1", b"EVIL-PATTERN"));
        assert_eq!(ps.scan(data).len(), 1);
        let tok = "opaque-token-value";
        assert!(verify_opaque_token(tok, &hash_opaque_token(tok)));
        assert!(!verify_opaque_token("wrong", &hash_opaque_token(tok)));
    }

    #[test]
    fn scanner_hardening() {
        let data = b"hello EVIL-PATTERN world";
        let mut hs = HashSignatureScanner::new(1);
        assert!(hs.add(&sha256_hex(data), "sig-1"));
        assert!(hs.add(&sha256_hex(data), "sig-1")); // idempotent even when full
        assert!(!hs.add(&sha256_hex(data), "sig-2")); // conflicting re-attribution refused
        assert!(!hs.add(&sha256_hex(b"other"), "  ")); // blank id refused
        hs.max_scan_bytes = 4;
        assert!(hs.scan_checked(data).is_err()); // oversize is an error, not clean
        let mut ps = BytePatternScanner::new(0, 0);
        assert!(ps.add("pat-1", b"EVIL-PATTERN"));
        assert!(ps.add("pat-1", b"EVIL-PATTERN"));
        assert!(!ps.add("pat-1", b"OTHER"));
        assert!(!ps.add("pat-2", b"EVIL-PATTERN"));
        assert!(!ps.add("", b"X"));
        ps.max_scan_bytes = 4;
        assert!(ps.scan_checked(data).is_err());
    }
}
