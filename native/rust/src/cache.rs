//! TTL + LRU cache — mirrors `src/cache.ts` (without single-flight loading,
//! which is async orchestration and stays in the host/TS layer; native hosts
//! load outside the lock and `set` the result).
//!
//! Arena + intrusive doubly-linked list: O(1) get/set/evict, no per-entry
//! allocation beyond the key/value themselves.
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CacheStats {
    pub size: usize,
    pub hits: u64,
    pub misses: u64,
    pub hit_rate: f64,
    pub evictions: u64,
    pub expirations: u64,
}

struct Node<V> {
    key: String,
    value: V,
    expires_at_ms: i64,
    tags: Vec<String>,
    prev: Option<usize>,
    next: Option<usize>,
}

pub struct NovaCache<V> {
    map: HashMap<String, usize>,
    nodes: Vec<Option<Node<V>>>,
    free: Vec<usize>,
    head: Option<usize>, // least recently used
    tail: Option<usize>, // most recently used
    max_entries: usize,
    default_ttl_ms: i64,
    pub hits: u64,
    pub misses: u64,
    pub evictions: u64,
    pub expirations: u64,
}

impl<V> NovaCache<V> {
    pub fn new(max_entries: usize, default_ttl_ms: i64) -> Self {
        Self {
            map: HashMap::new(),
            nodes: Vec::new(),
            free: Vec::new(),
            head: None,
            tail: None,
            max_entries: max_entries.max(1),
            default_ttl_ms,
            hits: 0,
            misses: 0,
            evictions: 0,
            expirations: 0,
        }
    }

    fn unlink(&mut self, idx: usize) {
        let (prev, next) = {
            let n = self.nodes[idx].as_ref().expect("live node");
            (n.prev, n.next)
        };
        match prev {
            Some(p) => self.nodes[p].as_mut().expect("live node").next = next,
            None => self.head = next,
        }
        match next {
            Some(n) => self.nodes[n].as_mut().expect("live node").prev = prev,
            None => self.tail = prev,
        }
        let node = self.nodes[idx].as_mut().expect("live node");
        node.prev = None;
        node.next = None;
    }

    fn push_tail(&mut self, idx: usize) {
        match self.tail {
            Some(t) => {
                self.nodes[t].as_mut().expect("live node").next = Some(idx);
                self.nodes[idx].as_mut().expect("live node").prev = Some(t);
            }
            None => self.head = Some(idx),
        }
        self.tail = Some(idx);
    }

    fn remove_idx(&mut self, idx: usize) {
        self.unlink(idx);
        if let Some(node) = self.nodes[idx].take() {
            self.map.remove(&node.key);
        }
        self.free.push(idx);
    }

    /// `now_ms` is caller-supplied (wall clock in hosts, fixed in tests).
    pub fn get(&mut self, key: &str, now_ms: i64) -> Option<&V> {
        let idx = match self.map.get(key) {
            Some(&idx) => idx,
            None => {
                self.misses += 1;
                return None;
            }
        };
        if now_ms >= self.nodes[idx].as_ref().expect("live node").expires_at_ms {
            self.remove_idx(idx);
            self.expirations += 1;
            self.misses += 1;
            return None;
        }
        self.unlink(idx);
        self.push_tail(idx);
        self.hits += 1;
        Some(&self.nodes[idx].as_ref().expect("live node").value)
    }

    pub fn set(&mut self, key: &str, value: V, ttl_ms: Option<i64>, tags: &[&str], now_ms: i64) {
        if let Some(&idx) = self.map.get(key) {
            self.remove_idx(idx);
        }
        let node = Node {
            key: key.to_owned(),
            value,
            expires_at_ms: now_ms + ttl_ms.unwrap_or(self.default_ttl_ms),
            tags: tags.iter().map(|t| (*t).to_owned()).collect(),
            prev: None,
            next: None,
        };
        let idx = match self.free.pop() {
            Some(i) => {
                self.nodes[i] = Some(node);
                i
            }
            None => {
                self.nodes.push(Some(node));
                self.nodes.len() - 1
            }
        };
        self.map.insert(key.to_owned(), idx);
        self.push_tail(idx);
        while self.map.len() > self.max_entries {
            let oldest = self.head.expect("non-empty cache has a head");
            self.remove_idx(oldest);
            self.evictions += 1;
        }
    }

    pub fn invalidate(&mut self, key: &str) -> bool {
        match self.map.get(key).copied() {
            Some(idx) => {
                self.remove_idx(idx);
                true
            }
            None => false,
        }
    }

    pub fn invalidate_prefix(&mut self, prefix: &str) -> usize {
        let keys: Vec<String> = self.map.keys().filter(|k| k.starts_with(prefix)).cloned().collect();
        let n = keys.len();
        for k in keys {
            self.invalidate(&k);
        }
        n
    }

    pub fn invalidate_tag(&mut self, tag: &str) -> usize {
        let keys: Vec<String> = self
            .nodes
            .iter()
            .flatten()
            .filter(|n| n.tags.iter().any(|t| t == tag))
            .map(|n| n.key.clone())
            .collect();
        let n = keys.len();
        for k in keys {
            self.invalidate(&k);
        }
        n
    }

    pub fn clear(&mut self) {
        self.map.clear();
        self.nodes.clear();
        self.free.clear();
        self.head = None;
        self.tail = None;
    }

    pub fn size(&self) -> usize {
        self.map.len()
    }

    pub fn stats(&self) -> CacheStats {
        let total = self.hits + self.misses;
        CacheStats {
            size: self.map.len(),
            hits: self.hits,
            misses: self.misses,
            hit_rate: if total > 0 { self.hits as f64 / total as f64 } else { 0.0 },
            evictions: self.evictions,
            expirations: self.expirations,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_set_and_stats() {
        let mut c: NovaCache<i64> = NovaCache::new(100, 60_000);
        c.set("a", 1, None, &[], 0);
        assert_eq!(c.get("a", 1), Some(&1));
        assert_eq!(c.get("missing", 1), None);
        let s = c.stats();
        assert_eq!((s.size, s.hits, s.misses), (1, 1, 1));
        assert!((s.hit_rate - 0.5).abs() < 1e-12);
    }

    #[test]
    fn ttl_expiry_counts_as_miss_and_expiration() {
        let mut c: NovaCache<i64> = NovaCache::new(100, 1000);
        c.set("a", 1, None, &[], 0);
        assert_eq!(c.get("a", 999), Some(&1));
        assert_eq!(c.get("a", 1000), None);
        assert_eq!(c.stats().expirations, 1);
        assert_eq!(c.size(), 0);
    }

    #[test]
    fn lru_eviction_respects_recency() {
        let mut c: NovaCache<i64> = NovaCache::new(2, 60_000);
        c.set("a", 1, None, &[], 0);
        c.set("b", 2, None, &[], 0);
        assert_eq!(c.get("a", 1), Some(&1)); // a now most-recent
        c.set("c", 3, None, &[], 2); // evicts b, not a
        assert_eq!(c.get("b", 3), None);
        assert_eq!(c.get("a", 3), Some(&1));
        assert_eq!(c.get("c", 3), Some(&3));
        assert_eq!(c.stats().evictions, 1);
    }

    #[test]
    fn overwrite_does_not_grow_or_evict() {
        let mut c: NovaCache<i64> = NovaCache::new(2, 60_000);
        c.set("a", 1, None, &[], 0);
        c.set("b", 2, None, &[], 0);
        c.set("a", 10, None, &[], 1);
        assert_eq!(c.size(), 2);
        assert_eq!(c.get("a", 2), Some(&10));
        assert_eq!(c.stats().evictions, 0);
    }

    #[test]
    fn invalidate_prefix_and_tag() {
        let mut c: NovaCache<i64> = NovaCache::new(100, 60_000);
        c.set("host:1", 1, None, &["hosts"], 0);
        c.set("host:2", 2, None, &["hosts"], 0);
        c.set("user:1", 3, None, &["users"], 0);
        assert_eq!(c.invalidate_prefix("host:"), 2);
        assert_eq!(c.invalidate_tag("users"), 1);
        assert_eq!(c.size(), 0);
        assert!(!c.invalidate("nope"));
    }
}
