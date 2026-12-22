package nova

import (
	"fmt"
	"math"
	"testing"
)

func TestAnomalyWarmupThenSpike(t *testing.T) {
	a := NewBaselineAnomaly()
	for i := 0; i < 30; i++ {
		if o := a.Observe("host", 50+float64(i%3)); o.Anomaly {
			t.Fatalf("warmup/normal must not flag: %+v", o)
		}
	}
	spike := a.Observe("host", 500)
	if !spike.WarmedUp || !spike.Anomaly || spike.ZScore < 3 {
		t.Fatalf("spike not flagged: %+v", spike)
	}
	if o := NewBaselineAnomaly().Observe("k", 42); o.Mean != 42 || o.Samples != 0 || o.WarmedUp {
		t.Fatalf("first sample seeds mean: %+v", o)
	}
}

func TestDispositionAndSeverity(t *testing.T) {
	d := NewDispositionLearner()
	if _, _, _, ok := d.Suggest("sig"); ok {
		t.Fatal("empty suggest must be not-ok")
	}
	for i := 0; i < 9; i++ {
		d.Record("sig", "benign")
	}
	d.Record("sig", "confirmed")
	disp, conf, samples, ok := d.Suggest("sig")
	if !ok || disp != "benign" || samples != 10 || math.Abs(conf-10.0/12.0) > 1e-12 || conf >= 1 {
		t.Fatalf("suggest = %q %v %d %v", disp, conf, samples, ok)
	}
	r := NewSeverityRouter()
	if r.Route(6, 0.9).Route != RouteAI || r.Route(7, 1).Route != RouteHuman ||
		r.Route(3, 0.5).Route != RouteHuman || r.Route(math.NaN(), 1).Route != RouteHuman {
		t.Fatal("severity rules violated")
	}
}

func TestRateLimiter(t *testing.T) {
	rl := NewRateLimiter(3, 1)
	for i := 0; i < 3; i++ {
		if !rl.AllowAt("k", 1, 0) {
			t.Fatal("burst should allow")
		}
	}
	if rl.AllowAt("k", 1, 0) {
		t.Fatal("empty bucket must deny")
	}
	if got := rl.RetryAfterMs("k", 1); got != 1000 {
		t.Fatalf("retryAfter = %d, want 1000", got)
	}
	if !rl.AllowAt("k", 1, 1000) {
		t.Fatal("refill should allow")
	}
	bounded := NewRateLimiterWithMaxKeys(1, 1, 4)
	for i := 0; i < 100; i++ {
		bounded.AllowAt(fmt.Sprintf("key%d", i), 1, int64(i))
		if bounded.Size() > 4 {
			t.Fatalf("size %d exceeded bound", bounded.Size())
		}
	}
}

func TestRateLimiterEvictionNeverResetsQuota(t *testing.T) {
	// refill 0: spent buckets never refill, so none is ever evictable.
	rl := NewRateLimiterWithMaxKeys(1, 0, 2)
	if !rl.AllowAt("victim", 1, 0) || rl.AllowAt("victim", 1, 0) {
		t.Fatal("victim burst/deny")
	}
	if !rl.AllowAt("other", 1, 0) { // map full, both depleted
		t.Fatal("other should allow")
	}
	for i := 0; i < 100; i++ {
		if rl.AllowAt(fmt.Sprintf("flood%d", i), 1, 0) {
			t.Fatal("new key must fail closed when full of depleted buckets")
		}
	}
	if rl.Size() != 2 || rl.AllowAt("victim", 1, 0) || rl.AllowAt("other", 1, 0) {
		t.Fatal("victim quota must not reset under fresh-key flood")
	}
}

func TestRateLimiterEvictsOnlyFullyRefilled(t *testing.T) {
	rl := NewRateLimiterWithMaxKeys(1, 0, 2)
	if rl.AllowAt("full", 2, 0) { // cost > capacity: bucket stays full
		t.Fatal("over-capacity cost must deny")
	}
	if !rl.AllowAt("victim", 1, 0) || !rl.AllowAt("new", 1, 0) {
		t.Fatal("full bucket should be evictable for a new key")
	}
	if rl.Size() != 2 || rl.AllowAt("victim", 1, 0) {
		t.Fatal("victim quota untouched")
	}
	rl2 := NewRateLimiterWithMaxKeys(1, 1, 1) // refills in 1000ms
	if !rl2.AllowAt("victim", 1, 0) {
		t.Fatal("victim burst")
	}
	if rl2.AllowAt("new", 1, 0) || rl2.AllowAt("victim", 1, 0) || rl2.AllowAt("new", 1, 999) {
		t.Fatal("not-yet-refilled bucket must not be evicted/reset")
	}
	if !rl2.AllowAt("new", 1, 1000) { // fully refilled: evictable
		t.Fatal("fully-refilled bucket should be evictable")
	}
	if rl2.Size() != 1 || rl2.AllowAt("victim", 1, 1000) {
		t.Fatal("new bucket depleted: victim fail-closed")
	}
}

func TestRateLimiterInvalidCost(t *testing.T) {
	rl := NewRateLimiter(1, 0)
	if rl.AllowAt("k", -100, 0) || rl.AllowAt("k", math.NaN(), 0) {
		t.Fatal("invalid cost must deny")
	}
	if !rl.AllowAt("k", 1, 0) || rl.AllowAt("k", 1, 0) {
		t.Fatal("negative cost minted tokens")
	}
}

func TestCache(t *testing.T) {
	c := NewNovaCache[int64](2, 60_000)
	c.Set("a", 1, 0, nil, 0)
	c.Set("b", 2, 0, nil, 0)
	if v, ok := c.Get("a", 1); !ok || v != 1 {
		t.Fatal("get a")
	}
	c.Set("c", 3, 0, nil, 2) // evicts b (LRU), not a
	if _, ok := c.Get("b", 3); ok {
		t.Fatal("b should be evicted")
	}
	if c.Stats().Evictions != 1 {
		t.Fatal("eviction count")
	}
	ttl := NewNovaCache[int64](100, 1000)
	ttl.Set("a", 1, 0, []string{"hosts"}, 0)
	if _, ok := ttl.Get("a", 1000); ok || ttl.Stats().Expirations != 1 {
		t.Fatal("ttl expiry")
	}
	ttl.Set("host:1", 1, 0, []string{"hosts"}, 0)
	ttl.Set("user:1", 2, 0, []string{"users"}, 0)
	if ttl.InvalidatePrefix("host:") != 1 || ttl.InvalidateTag("users") != 1 || ttl.Size() != 0 {
		t.Fatal("invalidate prefix/tag")
	}
}

func TestRedactAndTimingSafe(t *testing.T) {
	cases := map[string]string{
		"Authorization: Bearer abc.def-123":         "Authorization=[REDACTED]",
		"auth Bearer abc.def-123 ok":                "auth [REDACTED] ok",
		"login failed password=hunter2 user=bob":    "login failed password=[REDACTED] user=bob",
		"api_key: xyz123":                           "api_key=[REDACTED]",
		"API-KEY=xyz123":                            "API-KEY=[REDACTED]",
		"token = abc":                               "token =[REDACTED]",
		"key sk-12345678abcd end":                   "key [REDACTED] end",
		"ghp_12345678":                              "[REDACTED]",
		"github_pat_12345678":                       "[REDACTED]",
		"xoxb-12345678":                             "[REDACTED]",
		"sk-short":                                  "sk-short",
		"device-01 ok, severity 3, tokens=5 remain": "device-01 ok, severity 3, tokens=5 remain",
	}
	for in, want := range cases {
		if got := RedactSecrets(in); got != want {
			t.Errorf("RedactSecrets(%q) = %q, want %q", in, got, want)
		}
	}
	if !TimingSafeEqual("abc", "abc") || TimingSafeEqual("abc", "abd") || TimingSafeEqual("abc", "abcd") {
		t.Fatal("timing safe equal")
	}
}

// Benchmarks mirror bench/bench.mjs shapes (per-op key formatting included).

func BenchmarkCacheSet(b *testing.B) {
	c := NewNovaCache[int64](100_000, 60_000)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		c.Set(fmt.Sprintf("k%d", i%100_000), int64(i), 0, nil, 0)
	}
}

func BenchmarkCacheGet(b *testing.B) {
	c := NewNovaCache[int64](100_000, 60_000)
	for i := 0; i < 100_000; i++ {
		c.Set(fmt.Sprintf("k%d", i), int64(i), 0, nil, 0)
	}
	b.ReportAllocs()
	b.ResetTimer()
	hits := 0
	for i := 0; i < b.N; i++ {
		if _, ok := c.Get(fmt.Sprintf("k%d", i%100_000), 1); ok {
			hits++
		}
	}
	if hits == 0 {
		b.Fatal("no hits")
	}
}

func BenchmarkAnomalyObserve(b *testing.B) {
	a := NewBaselineAnomaly()
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		a.Observe(fmt.Sprintf("host%d", i%100), 50+math.Sin(float64(i))*5)
	}
}

func BenchmarkRateLimiterAllow(b *testing.B) {
	rl := NewRateLimiter(1e9, 1e9)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		rl.Allow(fmt.Sprintf("key%d", i%1000))
	}
}

func BenchmarkRedactSecrets(b *testing.B) {
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		_ = RedactSecrets("login failed password=<redacted>")
	}
}
