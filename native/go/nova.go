// Package nova is the Go mirror of Nova Engine's native hot paths.
//
// Proprietary; see ../../LICENSE. Not for Nexus Workspace/NovaNexus
// (it has its own engine).
//
// Semantics mirror the TypeScript implementations in ../../src (same math,
// same defaults: alpha 0.1, warmup 20, z-threshold 3; AI severity 1-6,
// human 7+). The rate limiter is strictly bounded at maxKeys and fail-closed
// for new keys when full (only fully-refilled buckets may be evicted).
// All types are safe for concurrent use. Standard library only.
package nova

import (
	"container/list"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Version is the Nova Engine version this module mirrors.
const Version = "0.3.15"

// ---------- BaselineAnomaly (mirrors src/smart.ts) ----------

type Observation struct {
	Anomaly  bool
	ZScore   float64
	Mean     float64
	StdDev   float64
	Samples  uint64
	WarmedUp bool
}

type series struct {
	mean     float64
	variance float64
	count    uint64
}

// BaselineAnomaly is EWMA baseline + z-score anomaly detection per key.
type BaselineAnomaly struct {
	mu         sync.Mutex
	series     map[string]*series
	alpha      float64
	warmup     uint64
	zThreshold float64
}

// NewBaselineAnomaly with TS defaults (alpha 0.1, warmup 20, z 3).
func NewBaselineAnomaly() *BaselineAnomaly { return NewBaselineAnomalyWith(0.1, 20, 3) }

func NewBaselineAnomalyWith(alpha float64, warmup uint64, zThreshold float64) *BaselineAnomaly {
	return &BaselineAnomaly{series: map[string]*series{}, alpha: alpha, warmup: warmup, zThreshold: zThreshold}
}

// Observe a value; verdict is computed BEFORE folding it into the baseline.
func (a *BaselineAnomaly) Observe(key string, value float64) Observation {
	a.mu.Lock()
	defer a.mu.Unlock()
	s, ok := a.series[key]
	if !ok {
		s = &series{mean: value}
		a.series[key] = s
	}
	stdDev := math.Sqrt(s.variance)
	z := 0.0
	if stdDev > 0 {
		z = math.Abs(value-s.mean) / stdDev
	}
	warmed := s.count >= a.warmup
	result := Observation{
		Anomaly: warmed && z >= a.zThreshold, ZScore: z, Mean: s.mean,
		StdDev: stdDev, Samples: s.count, WarmedUp: warmed,
	}
	delta := value - s.mean
	s.mean += a.alpha * delta
	s.variance = (1 - a.alpha) * (s.variance + a.alpha*delta*delta)
	s.count++
	return result
}

// Reset one key, or all keys when key is "".
func (a *BaselineAnomaly) Reset(key string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if key == "" {
		a.series = map[string]*series{}
	} else {
		delete(a.series, key)
	}
}

func (a *BaselineAnomaly) Keys() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	keys := make([]string, 0, len(a.series))
	for k := range a.series {
		keys = append(keys, k)
	}
	return keys
}

// ---------- DispositionLearner ----------

// DispositionLearner learns which outcome operators pick for a signature
// and suggests it back with Laplace-smoothed confidence (never 100%).
type DispositionLearner struct {
	mu     sync.Mutex
	counts map[string]map[string]uint64
}

func NewDispositionLearner() *DispositionLearner {
	return &DispositionLearner{counts: map[string]map[string]uint64{}}
}

func (d *DispositionLearner) Record(signature, disposition string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	m, ok := d.counts[signature]
	if !ok {
		m = map[string]uint64{}
		d.counts[signature] = m
	}
	m[disposition]++
}

// Suggest returns (disposition, confidence, samples, ok).
func (d *DispositionLearner) Suggest(signature string) (string, float64, uint64, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	m, ok := d.counts[signature]
	if !ok || len(m) == 0 {
		return "", 0, 0, false
	}
	best, bestCount, total := "", uint64(0), uint64(0)
	for disp, c := range m {
		total += c
		if c > bestCount {
			best, bestCount = disp, c
		}
	}
	confidence := float64(bestCount+1) / float64(total+uint64(len(m)))
	return best, confidence, total, true
}

// ---------- SeverityRouter ----------

type Route int

const (
	RouteAI Route = iota
	RouteHuman
)

func (r Route) String() string {
	if r == RouteHuman {
		return "human"
	}
	return "ai"
}

type SeverityDecision struct {
	Route      Route
	Reason     string
	Severity   float64
	Confidence float64
}

// SeverityRouter: Gustavo's rule — AI handles severity 1-6, human takes 7+.
// Low confidence escalates to human regardless of severity.
type SeverityRouter struct {
	AIMaxSeverity float64
	MinConfidence float64
}

func NewSeverityRouter() SeverityRouter { return SeverityRouter{AIMaxSeverity: 6, MinConfidence: 0.6} }

func (r SeverityRouter) Route(severity, confidence float64) SeverityDecision {
	mk := func(route Route, reason string) SeverityDecision {
		return SeverityDecision{Route: route, Reason: reason, Severity: severity, Confidence: confidence}
	}
	switch {
	case math.IsNaN(severity) || math.IsInf(severity, 0):
		return mk(RouteHuman, "invalid severity")
	case severity > r.AIMaxSeverity:
		return mk(RouteHuman, fmt.Sprintf("severity %v > %v (human tier)", severity, r.AIMaxSeverity))
	case confidence < r.MinConfidence:
		return mk(RouteHuman, fmt.Sprintf("confidence %.2f < %v", confidence, r.MinConfidence))
	default:
		return mk(RouteAI, fmt.Sprintf("severity %v within AI tier 1–%v, confidence ok", severity, r.AIMaxSeverity))
	}
}

// ---------- RateLimiter (mirrors src/security.ts) ----------

type bucket struct {
	tokens      float64
	updatedAtMs int64
}

// RateLimiter is a token-bucket limiter per key, strictly bounded at
// maxKeys. Eviction can never reset a client's quota: when full, only a
// bucket that has fully refilled by now may be evicted (recreating it later
// yields the same full bucket). If none is fully refilled, a NEW key is
// denied (fail-closed) instead of evicting a depleted bucket — a fresh-key
// flood cannot flush a victim's spent quota back to full. Existing keys are
// never denied by the bound. Trade-off: under a sustained fresh-key flood,
// legitimate new keys are denied until some bucket fully refills; size
// maxKeys for the real key population. Mirrors the TypeScript/Rust limiters.
type RateLimiter struct {
	mu              sync.Mutex
	buckets         map[string]*bucket
	capacity        float64
	refillPerSecond float64
	maxKeys         int
	// Earliest time any bucket could become fully refilled, cached after a
	// full-map scan found none evictable, so a fresh-key flood is denied in
	// O(1) instead of rescanning per key. Existing-key spends only push real
	// refill times later, so this stays a safe lower bound.
	blockedUntilMs int64
}

func NewRateLimiter(capacity, refillPerSecond float64) *RateLimiter {
	return NewRateLimiterWithMaxKeys(capacity, refillPerSecond, 100_000)
}

func NewRateLimiterWithMaxKeys(capacity, refillPerSecond float64, maxKeys int) *RateLimiter {
	if maxKeys < 1 {
		maxKeys = 1
	}
	return &RateLimiter{buckets: map[string]*bucket{}, capacity: capacity, refillPerSecond: refillPerSecond, maxKeys: maxKeys}
}

// Allow consumes one token if available. Uses wall clock.
func (rl *RateLimiter) Allow(key string) bool {
	return rl.AllowAt(key, 1, time.Now().UnixMilli())
}

// AllowAt is the deterministic-clock variant.
func (rl *RateLimiter) AllowAt(key string, cost float64, nowMs int64) bool {
	if math.IsNaN(cost) || math.IsInf(cost, 0) || cost <= 0 || math.IsNaN(rl.capacity) || math.IsInf(rl.capacity, 0) || rl.capacity <= 0 || math.IsNaN(rl.refillPerSecond) || math.IsInf(rl.refillPerSecond, 0) || rl.refillPerSecond < 0 {
		return false
	}
	rl.mu.Lock()
	defer rl.mu.Unlock()
	b, ok := rl.buckets[key]
	if !ok {
		if len(rl.buckets) >= rl.maxKeys && !rl.evictFullyRefilled(nowMs) {
			return false // fail-closed: never reset a depleted bucket's quota
		}
		b = &bucket{tokens: rl.capacity, updatedAtMs: nowMs}
		rl.buckets[key] = b
	}
	if elapsed := float64(nowMs-b.updatedAtMs) / 1000; elapsed > 0 {
		b.tokens = math.Min(rl.capacity, b.tokens+elapsed*rl.refillPerSecond)
		b.updatedAtMs = nowMs
	}
	if b.tokens >= cost {
		b.tokens -= cost
		return true
	}
	return false
}

// evictFullyRefilled evicts one fully-refilled bucket
// (least-recently-updated first). Returns false when none is evictable —
// the caller then denies the new key rather than resetting anyone's quota.
// Caller must hold rl.mu.
func (rl *RateLimiter) evictFullyRefilled(nowMs int64) bool {
	if nowMs < rl.blockedUntilMs {
		return false
	}
	earliest := int64(math.MaxInt64)
	victimKey, victimAt, found := "", int64(math.MaxInt64), false
	for k, ob := range rl.buckets {
		elapsed := float64(nowMs-ob.updatedAtMs) / 1000
		if elapsed < 0 {
			elapsed = 0
		}
		if ob.tokens+elapsed*rl.refillPerSecond >= rl.capacity-1e-9 {
			if !found || ob.updatedAtMs < victimAt {
				victimKey, victimAt, found = k, ob.updatedAtMs, true
			}
		} else if rl.refillPerSecond > 0 {
			ready := math.Ceil(float64(ob.updatedAtMs) + (rl.capacity-ob.tokens)/rl.refillPerSecond*1000)
			if ready < float64(earliest) {
				earliest = int64(ready)
			}
		}
	}
	if found {
		delete(rl.buckets, victimKey)
		rl.blockedUntilMs = 0
		return true
	}
	rl.blockedUntilMs = earliest // MaxInt64 when refill is 0
	return false
}

func (rl *RateLimiter) RetryAfterMs(key string, cost float64) int64 {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	b, ok := rl.buckets[key]
	if !ok {
		return 0
	}
	deficit := cost - b.tokens
	if deficit <= 0 {
		return 0
	}
	return int64(math.Ceil(deficit / rl.refillPerSecond * 1000))
}

func (rl *RateLimiter) Size() int {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	return len(rl.buckets)
}

// TimingSafeEqual is constant-time comparison; length mismatch = false.
func TimingSafeEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// ---------- NovaCache (mirrors src/cache.ts, minus single-flight) ----------

type CacheStats struct {
	Size        int
	Hits        uint64
	Misses      uint64
	HitRate     float64
	Evictions   uint64
	Expirations uint64
}

type cacheEntry[V any] struct {
	key         string
	value       V
	expiresAtMs int64
	tags        []string
}

// NovaCache is a TTL + LRU cache. Single-flight loading stays in the host
// (async orchestration); load outside, then Set.
type NovaCache[V any] struct {
	mu           sync.Mutex
	ll           *list.List // front = LRU, back = MRU; Value = *cacheEntry[V]
	items        map[string]*list.Element
	maxEntries   int
	defaultTtlMs int64
	hits         uint64
	misses       uint64
	evictions    uint64
	expirations  uint64
}

func NewNovaCache[V any](maxEntries int, defaultTtlMs int64) *NovaCache[V] {
	if maxEntries < 1 {
		maxEntries = 1
	}
	return &NovaCache[V]{ll: list.New(), items: map[string]*list.Element{}, maxEntries: maxEntries, defaultTtlMs: defaultTtlMs}
}

// Get returns (value, true) on a live hit. nowMs is caller-supplied.
func (c *NovaCache[V]) Get(key string, nowMs int64) (V, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var zero V
	el, ok := c.items[key]
	if !ok {
		c.misses++
		return zero, false
	}
	entry := el.Value.(*cacheEntry[V])
	if nowMs >= entry.expiresAtMs {
		c.removeElement(el)
		c.expirations++
		c.misses++
		return zero, false
	}
	c.ll.MoveToBack(el)
	c.hits++
	return entry.value, true
}

// Set with ttlMs <= 0 meaning "use default TTL".
func (c *NovaCache[V]) Set(key string, value V, ttlMs int64, tags []string, nowMs int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[key]; ok {
		c.removeElement(el)
	}
	ttl := ttlMs
	if ttl <= 0 {
		ttl = c.defaultTtlMs
	}
	el := c.ll.PushBack(&cacheEntry[V]{key: key, value: value, expiresAtMs: nowMs + ttl, tags: tags})
	c.items[key] = el
	for len(c.items) > c.maxEntries {
		c.removeElement(c.ll.Front())
		c.evictions++
	}
}

func (c *NovaCache[V]) removeElement(el *list.Element) {
	entry := el.Value.(*cacheEntry[V])
	delete(c.items, entry.key)
	c.ll.Remove(el)
}

func (c *NovaCache[V]) Invalidate(key string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.items[key]
	if !ok {
		return false
	}
	c.removeElement(el)
	return true
}

func (c *NovaCache[V]) InvalidatePrefix(prefix string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for el := c.ll.Front(); el != nil; {
		next := el.Next()
		if strings.HasPrefix(el.Value.(*cacheEntry[V]).key, prefix) {
			c.removeElement(el)
			n++
		}
		el = next
	}
	return n
}

func (c *NovaCache[V]) InvalidateTag(tag string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for el := c.ll.Front(); el != nil; {
		next := el.Next()
		for _, t := range el.Value.(*cacheEntry[V]).tags {
			if t == tag {
				c.removeElement(el)
				n++
				break
			}
		}
		el = next
	}
	return n
}

func (c *NovaCache[V]) Size() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.items)
}

func (c *NovaCache[V]) Stats() CacheStats {
	c.mu.Lock()
	defer c.mu.Unlock()
	total := c.hits + c.misses
	hitRate := 0.0
	if total > 0 {
		hitRate = float64(c.hits) / float64(total)
	}
	return CacheStats{Size: len(c.items), Hits: c.hits, Misses: c.misses, HitRate: hitRate, Evictions: c.evictions, Expirations: c.expirations}
}

// ---------- Signed-update version/rollout math (mirrors src/updates.ts) ----------
// Signature verification stays host/TS (Ed25519 manifest); these are the
// pure gates every host must agree on before downloading anything.

// CompareVersions compares semver-ish versions: >0 if a>b, <0 if a<b.
// Leading "v" stripped; segments split on "." and "-"; non-numeric = 0.
func CompareVersions(a, b string) int {
	pa := versionParts(a)
	pb := versionParts(b)
	n := len(pa)
	if len(pb) > n {
		n = len(pb)
	}
	for i := 0; i < n; i++ {
		var x, y int
		if i < len(pa) {
			x = pa[i]
		}
		if i < len(pb) {
			y = pb[i]
		}
		if x != y {
			return x - y
		}
	}
	return 0
}

func versionParts(v string) []int {
	v = strings.TrimPrefix(v, "v")
	fields := strings.FieldsFunc(v, func(r rune) bool { return r == '.' || r == '-' })
	parts := make([]int, len(fields))
	for i, f := range fields {
		n, err := strconv.Atoi(f)
		if err == nil {
			parts[i] = n
		}
	}
	return parts
}

// RolloutBucket is the deterministic staged-rollout bucket 0-99 for an
// install: SHA-256("app:version:installId") first 4 bytes BE mod 100,
// identical to TS inRollout.
func RolloutBucket(installID, app, version string) int {
	h := sha256.Sum256([]byte(app + ":" + version + ":" + installID))
	return int(binary.BigEndian.Uint32(h[:4]) % 100)
}

// InRollout reports whether the install is inside the rollout percent.
func InRollout(installID, app, version string, rolloutPercent int) bool {
	if rolloutPercent >= 100 {
		return true
	}
	if rolloutPercent <= 0 {
		return false
	}
	return RolloutBucket(installID, app, version) < rolloutPercent
}

// IsSafeRedirectPath mirrors TS isSafeRedirectPath: true only for a
// same-origin absolute path a browser cannot reinterpret as
// protocol-relative/off-origin (//host, /\host, any backslash,
// whitespace/control anywhere, encoded slash/backslash/control as
// the first segment).
func IsSafeRedirectPath(input string) bool {
	if len(input) == 0 || len(input) > 8192 || input[0] != '/' {
		return false
	}
	if len(input) > 1 && input[1] == '/' {
		return false
	}
	for i := 0; i < len(input); i++ {
		c := input[i]
		if c == '\\' || c <= 0x20 || c == 0x7f {
			return false
		}
	}
	if len(input) >= 4 && input[1] == '%' {
		enc := strings.ToLower(input[2:4])
		if enc == "2f" || enc == "5c" || enc == "09" || enc == "0a" || enc == "0d" || enc == "20" {
			return false
		}
	}
	return true
}

// SafeRedirectPath mirrors TS safeRedirectPath; an unsafe fallback
// is itself refused and "/" is used instead.
func SafeRedirectPath(input, fallback string) string {
	if IsSafeRedirectPath(input) {
		return input
	}
	if IsSafeRedirectPath(fallback) {
		return fallback
	}
	return "/"
}
