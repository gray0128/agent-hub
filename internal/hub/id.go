package hub

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"
)

const crockfordAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

var (
	ulidMu       sync.Mutex
	lastULIDTime int64
	lastULIDRand [10]byte

	validIDSegmentRe = regexp.MustCompile(`^[A-Za-z0-9._:@/-]{1,128}$`)
	validAgentRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	validLabelKeyRe  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$`)
)

// NewID generates a monotonic ULID with a domain prefix (e.g. "run_", "thr_", "key_", "nev_").
func NewID(prefix string) string {
	ulidMu.Lock()
	defer ulidMu.Unlock()

	nowMs := time.Now().UTC().UnixMilli()
	var entropy [10]byte
	if nowMs == lastULIDTime {
		entropy = lastULIDRand
		// Increment 80-bit big-endian entropy to preserve monotonicity within the same millisecond.
		for i := len(entropy) - 1; i >= 0; i-- {
			entropy[i]++
			if entropy[i] != 0 {
				break
			}
		}
	} else {
		_, _ = rand.Read(entropy[:])
		lastULIDTime = nowMs
	}
	lastULIDRand = entropy

	var out [26]byte
	// 48-bit timestamp -> 10 Crockford Base32 chars
	t := uint64(nowMs)
	for i := 9; i >= 0; i-- {
		out[i] = crockfordAlphabet[t&0x1F]
		t >>= 5
	}
	// 80-bit entropy -> 16 Crockford Base32 chars (5 bytes -> 8 chars, twice)
	encode5Bytes := func(src []byte, dst []byte) {
		v := (uint64(src[0]) << 32) |
			(uint64(src[1]) << 24) |
			(uint64(src[2]) << 16) |
			(uint64(src[3]) << 8) |
			uint64(src[4])
		for i := 7; i >= 0; i-- {
			dst[i] = crockfordAlphabet[v&0x1F]
			v >>= 5
		}
	}
	encode5Bytes(entropy[0:5], out[10:18])
	encode5Bytes(entropy[5:10], out[18:26])

	return prefix + string(out[:])
}

// GenerateToken generates a high-entropy prefixed API token (e.g. ahub_adm_<hex>).
func GenerateToken(scope string) (string, error) {
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	tag := "cli"
	switch scope {
	case "admin":
		tag = "adm"
	case "node":
		tag = "nod"
	}
	return fmt.Sprintf("ahub_%s_%s", tag, hex.EncodeToString(raw[:])), nil
}

// HashToken returns the lowercase SHA-256 hex digest of a bearer token.
func HashToken(token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return hex.EncodeToString(sum[:])
}

func nowUTC() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func formatUTC(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}

func isValidAgent(agent string) bool {
	return validAgentRe.MatchString(agent)
}

func hasControlChars(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func validateLabels(labels map[string]string) error {
	if len(labels) > 16 {
		return &Error{Status: 400, Code: "BAD_REQUEST", Message: "labels exceeds maximum of 16 entries"}
	}
	for k, v := range labels {
		if strings.HasPrefix(k, "ahub.") {
			return &Error{Status: 400, Code: "BAD_REQUEST", Message: fmt.Sprintf("label key %q uses reserved 'ahub.' prefix", k)}
		}
		if !validLabelKeyRe.MatchString(k) {
			return &Error{Status: 400, Code: "BAD_REQUEST", Message: fmt.Sprintf("invalid label key %q", k)}
		}
		if len(v) > 128 || hasControlChars(v) {
			return &Error{Status: 400, Code: "BAD_REQUEST", Message: fmt.Sprintf("invalid label value for %q", k)}
		}
	}
	return nil
}

// Error is a typed API error rendered in the standard Hub error envelope.
type Error struct {
	Status  int
	Code    string
	Message string
	Details map[string]interface{}
}

func (e *Error) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}
