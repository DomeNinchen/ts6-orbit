package main

import (
	"bytes"
	"errors"
	"log"
	"os"
	"testing"
)

// Text from the API cannot start a log line of its own.
func TestLogSafeReplacesControlCharacters(t *testing.T) {
	cases := map[string]string{
		"peer-1\n2026/12/16 [API] forged": "peer-1?2026/12/16 [API] forged",
		"https://x/a\r\nb\x1b[31m":        "https://x/a??b?[31m",
		"https://example.com/Grüße.mp4":   "https://example.com/Grüße.mp4",
	}
	for in, want := range cases {
		if got := logSafe(in); got != want {
			t.Errorf("logSafe(%q) = %q, want %q", in, got, want)
		}
	}
}

// debugf cleans the whole line, values printed with %v (errors) included.
func TestDebugfCleansWholeLine(t *testing.T) {
	t.Setenv("SIDECAR_DEBUG_LOGS", "1")
	var buf bytes.Buffer
	log.SetOutput(&buf)
	log.SetFlags(0)
	defer func() { log.SetOutput(os.Stderr); log.SetFlags(log.LstdFlags) }()
	debugf("[API] peer %s: %v", "p\n1", errors.New("bad\r\nforged"))
	if got, want := buf.String(), "[API] peer p?1: bad??forged\n"; got != want {
		t.Errorf("debugf wrote %q, want %q", got, want)
	}
}
