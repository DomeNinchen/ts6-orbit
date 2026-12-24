package main

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"testing"
)

// The encoder must not default to one thread per CPU: with 12 CPUs that
// took 10 of them for one 1080p60 stream and still dropped to 42 fps (issue #651).
func TestEncoderThreads(t *testing.T) {
	// Stands in for ffmpeg: only the arguments it is started with matter here.
	fake := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\nexec sleep 30\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FFMPEG_PATH", fake)

	for env, want := range map[string]string{
		"":  strconv.Itoa(min(runtime.NumCPU(), 2)),
		"5": "5", // an admin's own value still wins
	} {
		t.Setenv("VIDEO_ENCODE_THREADS", env)
		s := NewStream("")
		s.StartFFmpeg("clip.mp4", "", 0, 0, 0, "", false, 100, "")
		s.ffmpegLock.Lock()
		if s.ffmpeg == nil {
			s.ffmpegLock.Unlock()
			t.Fatal("the encoder did not start")
		}
		args := s.ffmpeg.Args
		s.StopFFmpegLocked()
		s.ffmpegLock.Unlock()

		i := slices.Index(args, "-threads")
		if i < 0 || args[i+1] != want {
			t.Errorf("VIDEO_ENCODE_THREADS=%q: ffmpeg arguments %v, want -threads %s", env, args, want)
		}
	}
}
