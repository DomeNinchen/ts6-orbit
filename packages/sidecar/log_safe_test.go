package main

import "testing"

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
