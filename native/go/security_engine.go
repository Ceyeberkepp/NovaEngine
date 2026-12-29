package nova

// Nova Security Engine — Go port (Gustavo 2026-12-29). Semantics mirror
// src/security-engine.ts: bounded fail-closed lockout, audit hash chain,
// auth/session token separation, opaque-token hash/verify, IOC matching,
// hash + literal byte-pattern scanning, watermark HMAC. Real vs seam:
// threat-intel feeds, YARA engine, and signature databases are host-loaded
// seams — the engine ships no invented indicators/signatures and a scanner
// error is never reported as clean. Proprietary; see ../../LICENSE.

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

// ---------- LockoutGuard ----------

type LockoutOptions struct {
	MaxFailures     int
	BaseLockMs      int64
	MaxLockMs       int64
	FailureWindowMs int64
	MaxKeys         int
}

type LockoutState struct {
	Locked       bool
	RetryAfterMs int64
	Failures     int
}

type lockoutEntry struct {
	failures      int
	lockedUntilMs int64
	lastFailureMs int64
	lockEpisodes  int
}

// LockoutGuard is a bounded, fail-closed login/enrollment lockout with
// exponential backoff. When full, only aged-out unlocked entries may be
// evicted; otherwise a new key's failure is recorded as locked rather
// than evicting a victim's failure count. Concurrent-safe.
type LockoutGuard struct {
	mu      sync.Mutex
	entries map[string]*lockoutEntry
	opts    LockoutOptions
}

func NewLockoutGuard(opts LockoutOptions) *LockoutGuard {
	if opts.MaxFailures <= 0 {
		opts.MaxFailures = 5
	}
	if opts.BaseLockMs <= 0 {
		opts.BaseLockMs = 60000
	}
	if opts.MaxLockMs < opts.BaseLockMs {
		opts.MaxLockMs = 3600000
		if opts.MaxLockMs < opts.BaseLockMs {
			opts.MaxLockMs = opts.BaseLockMs
		}
	}
	if opts.FailureWindowMs <= 0 {
		opts.FailureWindowMs = 900000
	}
	if opts.MaxKeys <= 0 {
		opts.MaxKeys = 100000
	}
	return &LockoutGuard{entries: map[string]*lockoutEntry{}, opts: opts}
}

func (g *LockoutGuard) effectiveFailures(e *lockoutEntry, nowMs int64) int {
	if e.lockedUntilMs > nowMs {
		return e.failures
	}
	if nowMs-e.lastFailureMs > g.opts.FailureWindowMs {
		return 0
	}
	return e.failures
}

func (g *LockoutGuard) Check(key string, nowMs int64) LockoutState {
	g.mu.Lock()
	defer g.mu.Unlock()
	e := g.entries[key]
	if e == nil {
		return LockoutState{}
	}
	if e.lockedUntilMs > nowMs {
		return LockoutState{Locked: true, RetryAfterMs: e.lockedUntilMs - nowMs, Failures: e.failures}
	}
	return LockoutState{Failures: g.effectiveFailures(e, nowMs)}
}

func (g *LockoutGuard) RecordFailure(key string, nowMs int64) LockoutState {
	g.mu.Lock()
	defer g.mu.Unlock()
	e := g.entries[key]
	if e == nil {
		if len(g.entries) >= g.opts.MaxKeys && !g.evictAgedOut(nowMs) {
			return LockoutState{Locked: true, RetryAfterMs: g.opts.BaseLockMs, Failures: g.opts.MaxFailures}
		}
		e = &lockoutEntry{}
		g.entries[key] = e
	}
	if e.lockedUntilMs > nowMs {
		return LockoutState{Locked: true, RetryAfterMs: e.lockedUntilMs - nowMs, Failures: e.failures}
	}
	e.failures = g.effectiveFailures(e, nowMs) + 1
	e.lastFailureMs = nowMs
	if e.failures >= g.opts.MaxFailures {
		lockMs := g.opts.BaseLockMs << e.lockEpisodes
		if lockMs > g.opts.MaxLockMs || lockMs <= 0 {
			lockMs = g.opts.MaxLockMs
		}
		e.lockedUntilMs = nowMs + lockMs
		e.lockEpisodes++
		return LockoutState{Locked: true, RetryAfterMs: lockMs, Failures: e.failures}
	}
	return LockoutState{Failures: e.failures}
}

func (g *LockoutGuard) RecordSuccess(key string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.entries, key)
}

func (g *LockoutGuard) Size() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.entries)
}

func (g *LockoutGuard) evictAgedOut(nowMs int64) bool {
	for k, e := range g.entries {
		if e.lockedUntilMs <= nowMs && nowMs-e.lastFailureMs > g.opts.FailureWindowMs {
			delete(g.entries, k)
			return true
		}
	}
	return false
}

// ---------- Audit hash chain ----------

const AuditGenesisHash = "0000000000000000000000000000000000000000000000000000000000000000"

type AuditEntry struct {
	Seq      int64
	TsMs     int64
	Actor    string
	Action   string
	Details  string
	PrevHash string
	Hash     string
}

func AuditEntryHash(seq, tsMs int64, actor, action, details, prevHash string) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%d|%d|%s|%s|%s", prevHash, seq, tsMs, actor, action, details)))
	return hex.EncodeToString(sum[:])
}

func VerifyAuditChain(entries []AuditEntry, anchorHash string) bool {
	if anchorHash == "" {
		anchorHash = AuditGenesisHash
	}
	prev := anchorHash
	var lastSeq int64
	for i, e := range entries {
		if e.PrevHash != prev {
			return false
		}
		if i > 0 && e.Seq != lastSeq+1 {
			return false
		}
		if AuditEntryHash(e.Seq, e.TsMs, e.Actor, e.Action, e.Details, e.PrevHash) != e.Hash {
			return false
		}
		prev = e.Hash
		lastSeq = e.Seq
	}
	return true
}

// AuditHashChain is an append-only tamper-evident audit log. Details are
// secret-redacted before hashing. Bounded retention keeps the last
// trimmed hash as anchor so the retained segment still verifies.
type AuditHashChain struct {
	mu         sync.Mutex
	retained   []AuditEntry
	nextSeq    int64
	anchorHash string
	lastHash   string
	maxEntries int
}

func NewAuditHashChain(maxEntries int) *AuditHashChain {
	if maxEntries <= 0 {
		maxEntries = 10000
	}
	return &AuditHashChain{nextSeq: 1, anchorHash: AuditGenesisHash, lastHash: AuditGenesisHash, maxEntries: maxEntries}
}

func (c *AuditHashChain) Append(actor, action, details string, tsMs int64) AuditEntry {
	c.mu.Lock()
	defer c.mu.Unlock()
	clean := RedactSecrets(details)
	e := AuditEntry{
		Seq: c.nextSeq, TsMs: tsMs, Actor: actor, Action: action, Details: clean,
		PrevHash: c.lastHash,
		Hash:     AuditEntryHash(c.nextSeq, tsMs, actor, action, clean, c.lastHash),
	}
	c.nextSeq++
	c.lastHash = e.Hash
	c.retained = append(c.retained, e)
	for len(c.retained) > c.maxEntries {
		c.anchorHash = c.retained[0].Hash
		c.retained = c.retained[1:]
	}
	return e
}

func (c *AuditHashChain) Entries() []AuditEntry {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]AuditEntry(nil), c.retained...)
}

func (c *AuditHashChain) Anchor() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.anchorHash
}

func (c *AuditHashChain) Verify() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return VerifyAuditChain(c.retained, c.anchorHash)
}

// ---------- Tokens ----------

// TokenKind separates auth (proves identity to obtain a session) from
// session (the ongoing session) — never interchangeable.
type TokenKind string

const (
	TokenAuth       TokenKind = "auth"
	TokenSession    TokenKind = "session"
	TokenAPI        TokenKind = "api"
	TokenEnrollment TokenKind = "enrollment"
)

type TokenClaims struct {
	Kind        TokenKind
	Purpose     string
	IssuedAtMs  int64
	ExpiresAtMs int64
}

func ValidateTokenClaims(claims *TokenClaims, expectedKind TokenKind, expectedPurpose string, nowMs int64) (bool, string) {
	if claims == nil {
		return false, "no token"
	}
	if claims.Kind != expectedKind {
		return false, fmt.Sprintf("token kind %s is not %s", claims.Kind, expectedKind)
	}
	if claims.Purpose != expectedPurpose {
		return false, "token purpose mismatch"
	}
	if claims.ExpiresAtMs <= claims.IssuedAtMs {
		return false, "token times invalid"
	}
	if nowMs >= claims.ExpiresAtMs {
		return false, "token expired"
	}
	if nowMs < claims.IssuedAtMs {
		return false, "token not yet valid"
	}
	return true, "ok"
}

func SessionStillValid(createdAtMs, lastSeenAtMs, nowMs, idleMs, absoluteMs int64) bool {
	if idleMs <= 0 {
		idleMs = 30 * 60000
	}
	if absoluteMs <= 0 {
		absoluteMs = 12 * 3600000
	}
	return nowMs >= createdAtMs && nowMs-lastSeenAtMs <= idleMs && nowMs-createdAtMs <= absoluteMs
}

func GenerateOpaqueToken(numBytes int) (string, error) {
	if numBytes < 16 {
		numBytes = 32
	}
	if numBytes > 64 {
		numBytes = 64
	}
	b := make([]byte, numBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func HashOpaqueToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func VerifyOpaqueToken(token, storedHashHex string) bool {
	if token == "" || len(storedHashHex) != 64 {
		return false
	}
	if _, err := hex.DecodeString(storedHashHex); err != nil {
		return false
	}
	return TimingSafeEqual(HashOpaqueToken(token), strings.ToLower(storedHashHex))
}

// ---------- IOC matching ----------

type IndicatorType string

const (
	IndicatorSHA256 IndicatorType = "sha256"
	IndicatorSHA1   IndicatorType = "sha1"
	IndicatorMD5    IndicatorType = "md5"
	IndicatorDomain IndicatorType = "domain"
	IndicatorIP     IndicatorType = "ip"
	IndicatorURL    IndicatorType = "url"
	IndicatorEmail  IndicatorType = "email"
)

type Indicator struct {
	Type   IndicatorType
	Value  string
	Source string
}

var (
	reHex64  = regexp.MustCompile(`^[0-9a-f]{64}$`)
	reHex40  = regexp.MustCompile(`^[0-9a-f]{40}$`)
	reHex32  = regexp.MustCompile(`^[0-9a-f]{32}$`)
	reDomain = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)
	reEmail  = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)
)

// NormalizeIndicator returns the canonical value or "" if invalid.
func NormalizeIndicator(t IndicatorType, raw string) string {
	v := strings.ToLower(strings.TrimSpace(raw))
	v = strings.ReplaceAll(v, "[.]", ".")
	v = strings.ReplaceAll(v, "(dot)", ".")
	switch t {
	case IndicatorSHA256:
		if reHex64.MatchString(v) {
			return v
		}
	case IndicatorSHA1:
		if reHex40.MatchString(v) {
			return v
		}
	case IndicatorMD5:
		if reHex32.MatchString(v) {
			return v
		}
	case IndicatorDomain:
		v = strings.TrimPrefix(strings.TrimPrefix(v, "https://"), "http://")
		v = strings.Split(v, "/")[0]
		v = strings.Split(v, ":")[0]
		v = strings.TrimSuffix(v, ".")
		if reDomain.MatchString(v) {
			return v
		}
	case IndicatorIP:
		if ip := net.ParseIP(v); ip != nil {
			// Reject leading-zero IPv4 forms (parser-ambiguity risk).
			if strings.Contains(v, ".") {
				for _, p := range strings.Split(v, ".") {
					if n, err := strconv.Atoi(p); err != nil || strconv.Itoa(n) != p {
						return ""
					}
				}
			}
			return v
		}
	case IndicatorURL:
		raw2 := v
		if !strings.Contains(raw2, "://") {
			raw2 = "http://" + raw2
		}
		if u, err := url.Parse(raw2); err == nil && u.Hostname() != "" {
			host := strings.TrimSuffix(u.Hostname(), ".")
			if u.Path == "/" {
				return host
			}
			return host + u.Path
		}
	case IndicatorEmail:
		if reEmail.MatchString(v) {
			return v
		}
	}
	return ""
}

// IocMatcher is a bounded indicator matcher. Domain indicators also match
// subdomains (never the reverse). Ships with NO indicators: hosts load
// real feeds and report feed status honestly.
type IocMatcher struct {
	mu    sync.Mutex
	sets  map[IndicatorType]map[string]Indicator
	total int
	max   int
}

func NewIocMatcher(maxIndicators int) *IocMatcher {
	if maxIndicators <= 0 {
		maxIndicators = 1000000
	}
	return &IocMatcher{sets: map[IndicatorType]map[string]Indicator{}, max: maxIndicators}
}

func (m *IocMatcher) Add(t IndicatorType, value, source string) bool {
	norm := NormalizeIndicator(t, value)
	if norm == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	set := m.sets[t]
	if set == nil {
		set = map[string]Indicator{}
		m.sets[t] = set
	}
	if _, ok := set[norm]; ok {
		return true
	}
	if m.total >= m.max {
		return false
	}
	set[norm] = Indicator{Type: t, Value: norm, Source: source}
	m.total++
	return true
}

func (m *IocMatcher) Match(t IndicatorType, value string) (Indicator, bool) {
	norm := NormalizeIndicator(t, value)
	if norm == "" {
		return Indicator{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if ind, ok := m.sets[t][norm]; ok {
		return ind, true
	}
	if t == IndicatorDomain {
		parts := strings.Split(norm, ".")
		for i := 1; i < len(parts)-1; i++ {
			if ind, ok := m.sets[t][strings.Join(parts[i:], ".")]; ok {
				return ind, true
			}
		}
	}
	if t == IndicatorURL {
		host := strings.Split(norm, "/")[0]
		// Inline domain match (mutex already held).
		if ind, ok := m.sets[IndicatorDomain][host]; ok {
			return ind, true
		}
		parts := strings.Split(host, ".")
		for i := 1; i < len(parts)-1; i++ {
			if ind, ok := m.sets[IndicatorDomain][strings.Join(parts[i:], ".")]; ok {
				return ind, true
			}
		}
	}
	return Indicator{}, false
}

func (m *IocMatcher) Size() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.total
}

// ---------- Scanners ----------

type ScanHit struct {
	Scanner     string
	SignatureID string
	Detail      string
}

type SignatureScanner interface {
	Name() string
	Scan(data []byte) ([]ScanHit, error)
}

// MaxScanBytes is the default scan-size bound (v0.3.1): larger data is an
// error, never a silent "clean" and never an unbounded scan.
const MaxScanBytes = 64 * 1024 * 1024

func validSignatureID(id string) bool {
	return strings.TrimSpace(id) != "" && len(id) <= 256
}

// HashSignatureScanner scans against a host-loaded SHA-256 set (bounded).
// Duplicate rule (v0.3.1): same hash+id idempotent (true, even when full);
// same hash under a different id refused, so a feed reload cannot silently
// re-attribute a signature. Blank ids refused. Oversize data errors.
type HashSignatureScanner struct {
	mu           sync.Mutex
	hashes       map[string]string
	max          int
	MaxScanBytes int // <=0 means MaxScanBytes default
}

func NewHashSignatureScanner(maxSignatures int) *HashSignatureScanner {
	if maxSignatures <= 0 {
		maxSignatures = 5000000
	}
	return &HashSignatureScanner{hashes: map[string]string{}, max: maxSignatures, MaxScanBytes: MaxScanBytes}
}

func (s *HashSignatureScanner) scanBound() int {
	if s.MaxScanBytes > 0 {
		return s.MaxScanBytes
	}
	return MaxScanBytes
}

func (s *HashSignatureScanner) Name() string { return "nova-hash-signatures" }

func (s *HashSignatureScanner) Add(sha256Hex, id string) bool {
	norm := NormalizeIndicator(IndicatorSHA256, sha256Hex)
	if norm == "" || !validSignatureID(id) {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing, ok := s.hashes[norm]; ok {
		return existing == id
	}
	if len(s.hashes) >= s.max {
		return false
	}
	s.hashes[norm] = id
	return true
}

func (s *HashSignatureScanner) Scan(data []byte) ([]ScanHit, error) {
	if len(data) > s.scanBound() {
		return nil, fmt.Errorf("nova-hash-signatures: %d bytes exceeds maxScanBytes %d", len(data), s.scanBound())
	}
	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])
	s.mu.Lock()
	id, ok := s.hashes[digest]
	s.mu.Unlock()
	if !ok {
		return nil, nil
	}
	return []ScanHit{{Scanner: s.Name(), SignatureID: id, Detail: "sha256 " + digest}}, nil
}

// BytePatternScanner is a literal byte-pattern scanner. Honest limit:
// NOT YARA (no rule language/conditions); hosts plug real YARA behind
// SignatureScanner. Bounded patterns/pattern size.
type BytePatternScanner struct {
	mu       sync.Mutex
	patterns []struct {
		id    string
		bytes []byte
	}
	byID            map[string][]byte
	byBytes         map[string]bool
	maxPatterns     int
	maxPatternBytes int
	MaxScanBytes    int // <=0 means MaxScanBytes default
}

func NewBytePatternScanner(maxPatterns, maxPatternBytes int) *BytePatternScanner {
	if maxPatterns <= 0 {
		maxPatterns = 100000
	}
	if maxPatternBytes <= 0 {
		maxPatternBytes = 4096
	}
	return &BytePatternScanner{maxPatterns: maxPatterns, maxPatternBytes: maxPatternBytes,
		byID: map[string][]byte{}, byBytes: map[string]bool{}, MaxScanBytes: MaxScanBytes}
}

func (s *BytePatternScanner) scanBound() int {
	if s.MaxScanBytes > 0 {
		return s.MaxScanBytes
	}
	return MaxScanBytes
}

func (s *BytePatternScanner) Name() string { return "nova-byte-patterns" }

// Add mirrors the hash duplicate rule: same id+bytes idempotent, same id
// with different bytes (or same bytes under another id) refused. Pattern
// bytes are copied; blank ids refused.
func (s *BytePatternScanner) Add(id string, pattern []byte) bool {
	if !validSignatureID(id) || len(pattern) == 0 || len(pattern) > s.maxPatternBytes {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing, ok := s.byID[id]; ok {
		return bytes.Equal(existing, pattern)
	}
	if s.byBytes[string(pattern)] {
		return false
	}
	if len(s.patterns) >= s.maxPatterns {
		return false
	}
	copied := append([]byte(nil), pattern...)
	s.patterns = append(s.patterns, struct {
		id    string
		bytes []byte
	}{id, copied})
	s.byID[id] = copied
	s.byBytes[string(copied)] = true
	return true
}

func (s *BytePatternScanner) Scan(data []byte) ([]ScanHit, error) {
	if len(data) > s.scanBound() {
		return nil, fmt.Errorf("nova-byte-patterns: %d bytes exceeds maxScanBytes %d", len(data), s.scanBound())
	}
	s.mu.Lock()
	pats := append([]struct {
		id    string
		bytes []byte
	}(nil), s.patterns...)
	s.mu.Unlock()
	var hits []ScanHit
	for _, p := range pats {
		if at := bytes.Index(data, p.bytes); at >= 0 {
			hits = append(hits, ScanHit{Scanner: s.Name(), SignatureID: p.id, Detail: fmt.Sprintf("pattern at offset %d", at)})
		}
	}
	return hits, nil
}

// ScanWithScanners aggregates honestly: clean only when every scanner ran
// and found nothing; errored scanners are named, never treated as clean.
// Data over MaxScanBytes is not scanned: every scanner errors, clean false.
func ScanWithScanners(scanners []SignatureScanner, data []byte) (hits []ScanHit, errored []string, clean bool) {
	return ScanWithScannersBounded(scanners, data, MaxScanBytes)
}

// ScanWithScannersBounded is ScanWithScanners with an explicit size bound
// (<=0 means the MaxScanBytes default).
func ScanWithScannersBounded(scanners []SignatureScanner, data []byte, maxBytes int) (hits []ScanHit, errored []string, clean bool) {
	if maxBytes <= 0 {
		maxBytes = MaxScanBytes
	}
	if len(data) > maxBytes {
		for _, s := range scanners {
			errored = append(errored, s.Name())
		}
		return nil, errored, false
	}
	for _, s := range scanners {
		h, err := s.Scan(data)
		if err != nil {
			errored = append(errored, s.Name())
			continue
		}
		hits = append(hits, h...)
	}
	return hits, errored, len(hits) == 0 && len(errored) == 0
}

// ---------- Watermark ----------

func CreateWatermark(secret, payload string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

func VerifyWatermark(secret, payload, watermark string) bool {
	if len(watermark) != 64 {
		return false
	}
	if _, err := hex.DecodeString(watermark); err != nil {
		return false
	}
	return TimingSafeEqual(CreateWatermark(secret, payload), strings.ToLower(watermark))
}
