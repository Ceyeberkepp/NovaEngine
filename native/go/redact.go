package nova

import "strings"

// RedactSecrets redacts obvious secrets from log lines / error messages.
// Hand-rolled scanner, three passes mirroring the TypeScript redactSecrets
// regexes in the same order:
//  1. \bBearer\s+[A-Za-z0-9._~+/=-]+
//  2. \b(password|passwd|secret|token|api[_-]?key|authorization|cookie)\b\s*[:=]\s*\S+
//  3. \b(sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b
func RedactSecrets(text string) string {
	return redactPrefixed(redactKeyValues(redactBearer(text)))
}

func isWord(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '_'
}
func isAlpha(b byte) bool { return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' }
func isSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\f' || b == '\v'
}
func boundaryBefore(s string, i int) bool { return i == 0 || !isWord(s[i-1]) }

// matchCI: case-insensitive ASCII prefix at i; returns end or -1.
func matchCI(s string, i int, pat string) int {
	if i+len(pat) > len(s) {
		return -1
	}
	for j := 0; j < len(pat); j++ {
		a, b := s[i+j], pat[j]
		if a >= 'A' && a <= 'Z' {
			a += 'a' - 'A'
		}
		if b >= 'A' && b <= 'Z' {
			b += 'a' - 'A'
		}
		if a != b {
			return -1
		}
	}
	return i + len(pat)
}

func redactBearer(text string) string {
	var out strings.Builder
	out.Grow(len(text))
	copied := 0
	for i := 0; i < len(text); i++ {
		if boundaryBefore(text, i) && strings.HasPrefix(text[i:], "Bearer") {
			j := i + 6
			ws := j
			for j < len(text) && isSpace(text[j]) {
				j++
			}
			if j > ws {
				tok := j
				for j < len(text) && (isWord(text[j]) && text[j] != '_' || strings.IndexByte("._~+/=-", text[j]) >= 0) {
					j++
				}
				if j > tok {
					out.WriteString(text[copied:i])
					out.WriteString("[REDACTED]")
					i = j - 1
					copied = j
					continue
				}
			}
		}
	}
	out.WriteString(text[copied:])
	return out.String()
}

// matchKeyValue returns (sepIdx, valEnd, ok).
func matchKeyValue(s string, i int) (int, int, bool) {
	keyEnd := -1
	for _, key := range []string{"authorization", "password", "passwd", "secret", "cookie", "token"} {
		if end := matchCI(s, i, key); end >= 0 && (end >= len(s) || !isWord(s[end])) {
			keyEnd = end
			break
		}
	}
	if keyEnd < 0 {
		if end := matchCI(s, i, "api"); end >= 0 {
			if end < len(s) && (s[end] == '_' || s[end] == '-') {
				end++
			}
			if end2 := matchCI(s, end, "key"); end2 >= 0 && (end2 >= len(s) || !isWord(s[end2])) {
				keyEnd = end2
			}
		}
	}
	if keyEnd < 0 {
		return 0, 0, false
	}
	j := keyEnd
	for j < len(s) && isSpace(s[j]) {
		j++
	}
	if j >= len(s) || (s[j] != ':' && s[j] != '=') {
		return 0, 0, false
	}
	sep := j
	j++
	for j < len(s) && isSpace(s[j]) {
		j++
	}
	valStart := j
	for j < len(s) && !isSpace(s[j]) {
		j++
	}
	if j == valStart {
		return 0, 0, false
	}
	return sep, j, true
}

func redactKeyValues(text string) string {
	var out strings.Builder
	out.Grow(len(text))
	copied := 0
	for i := 0; i < len(text); i++ {
		if boundaryBefore(text, i) && isAlpha(text[i]) {
			if sep, valEnd, ok := matchKeyValue(text, i); ok {
				out.WriteString(text[copied:sep])
				out.WriteString("=[REDACTED]")
				i = valEnd - 1
				copied = valEnd
			}
		}
	}
	out.WriteString(text[copied:])
	return out.String()
}

func matchPrefixed(s string, i int) int {
	prefixEnd := -1
	for _, p := range []string{"github_pat", "xoxb", "xoxa", "xoxp", "xoxr", "xoxs", "ghp", "sk", "pk"} {
		if strings.HasPrefix(s[i:], p) {
			prefixEnd = i + len(p)
			break
		}
	}
	if prefixEnd < 0 {
		return -1
	}
	j := prefixEnd
	if j >= len(s) || (s[j] != '-' && s[j] != '_') {
		return -1
	}
	j++
	bodyStart := j
	for j < len(s) && (isWord(s[j]) || s[j] == '-') {
		j++
	}
	end := j
	for end > bodyStart && s[end-1] == '-' {
		end--
	}
	if end-bodyStart >= 8 {
		return end
	}
	return -1
}

func redactPrefixed(text string) string {
	var out strings.Builder
	out.Grow(len(text))
	copied := 0
	for i := 0; i < len(text); i++ {
		if boundaryBefore(text, i) && isAlpha(text[i]) {
			if end := matchPrefixed(text, i); end >= 0 {
				out.WriteString(text[copied:i])
				out.WriteString("[REDACTED]")
				i = end - 1
				copied = end
			}
		}
	}
	out.WriteString(text[copied:])
	return out.String()
}
