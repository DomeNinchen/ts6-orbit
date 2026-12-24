package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// testAPI is a sidecar behind its real HTTP API, driven the way the backend does it.
type testAPI struct {
	t       *testing.T
	sidecar *Sidecar
	url     string
}

func newTestAPI(t *testing.T) *testAPI {
	t.Helper()
	t.Setenv("STUN_SERVERS", "stun:127.0.0.1:1")
	sidecar := NewSidecar()
	if _, err := sidecar.open(""); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(newAPI(sidecar))
	t.Cleanup(func() { server.Close(); sidecar.closeAll() })
	return &testAPI{t, sidecar, server.URL}
}

func (a *testAPI) post(path string, body map[string]any) (int, string) {
	a.t.Helper()
	raw, _ := json.Marshal(body)
	if body == nil {
		raw = nil
	}
	res, err := http.Post(a.url+path, "application/json", bytes.NewReader(raw))
	if err != nil {
		a.t.Fatal(err)
	}
	defer res.Body.Close()
	text, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(text)
}

func (a *testAPI) get(path string) map[string]any {
	a.t.Helper()
	res, err := http.Get(a.url + path)
	if err != nil {
		a.t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil || res.StatusCode != 200 {
		a.t.Fatalf("GET %s: status %d, %v", path, res.StatusCode, err)
	}
	return out
}

// watch joins a stream as a viewer and returns the marks of the pictures that arrive.
func (a *testAPI) watch(stream, id string) <-chan byte {
	a.t.Helper()
	name := func(body map[string]any) map[string]any {
		if stream != "" { // a backend that knows only one stream names none
			body["stream"] = stream
		}
		return body
	}
	status, text := a.post("/peer/create", name(map[string]any{"id": id}))
	if status != 200 {
		a.t.Fatalf("create viewer of %q: %d %s", stream, status, text)
	}
	var offer struct{ SDP string }
	json.Unmarshal([]byte(text), &offer)

	rx, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		a.t.Fatal(err)
	}
	a.t.Cleanup(func() { rx.Close() })
	marks := make(chan byte, 4096)
	rx.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			pkt, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			if track.Kind() == webrtc.RTPCodecTypeVideo {
				marks <- pkt.Payload[len(pkt.Payload)-1]
			}
		}
	})
	if err := rx.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP}); err != nil {
		a.t.Fatal(err)
	}
	answer, err := rx.CreateAnswer(nil)
	if err != nil {
		a.t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(rx)
	if err := rx.SetLocalDescription(answer); err != nil {
		a.t.Fatal(err)
	}
	<-gathered
	if status, text := a.post("/peer/answer", name(map[string]any{"id": id, "sdp": rx.LocalDescription().SDP})); status != 200 || !strings.Contains(text, `"applied":true`) {
		a.t.Fatalf("answer for %q: %d %s", stream, status, text)
	}
	return marks
}

// feed stands in for a stream's ffmpeg: keyframes that end in the given mark, until the test is over.
func (a *testAPI) feed(stream string, mark byte) {
	a.t.Helper()
	port := int(a.get("/stats?stream=" + stream)["videoPort"].(float64))
	conn, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port})
	if err != nil {
		a.t.Fatal(err)
	}
	done := make(chan struct{})
	a.t.Cleanup(func() { close(done); conn.Close() })
	go func() {
		for i := uint32(0); ; i++ {
			select {
			case <-done:
				return
			case <-time.After(20 * time.Millisecond):
			}
			raw, _ := (&rtp.Packet{
				Header:  rtp.Header{Version: 2, PayloadType: 96, SequenceNumber: uint16(i), Timestamp: i * 1800, Marker: true},
				Payload: []byte{0x10, 0x00, 0x00, 0x00, mark},
			}).Marshal()
			conn.Write(raw)
		}
	}()
}

// onlyMark fails unless pictures arrive and every one of them carries the mark.
func onlyMark(t *testing.T, marks <-chan byte, want byte, wait time.Duration) {
	t.Helper()
	for len(marks) > 0 { // whatever is left from before
		<-marks
	}
	for n := 0; n < 10; n++ {
		select {
		case got := <-marks:
			if got != want {
				t.Fatalf("picture %q arrived, want only %q", got, want)
			}
		case <-time.After(wait):
			t.Fatalf("no picture %q arrived", want)
		}
	}
}

// Three streams at once, one of them without a name as an older backend runs it. The same person
// watches all three (TeamSpeak client IDs repeat between streams and servers) and sees the right
// picture in each; ending one leaves the others and their viewers alone.
func TestStreamsStayApart(t *testing.T) {
	a := newTestAPI(t)
	streams := map[string]byte{"": 'A', "1": 'B', "2": 'C'}
	marks := map[string]<-chan byte{}
	for stream, mark := range streams {
		marks[stream] = a.watch(stream, "310")
		a.feed(stream, mark)
	}
	for stream, mark := range streams {
		onlyMark(t, marks[stream], mark, 10*time.Second)
	}

	if named := a.get("/stats")["streams"].(map[string]any); len(named) != 2 || named["1"].(map[string]any)["peerCount"] != 1.0 {
		t.Fatalf("/stats lists %v, want streams 1 and 2 with one viewer each", named)
	}

	if status, text := a.post("/stream/close", map[string]any{"stream": "1"}); status != 200 {
		t.Fatalf("close: %d %s", status, text)
	}
	time.Sleep(200 * time.Millisecond)
	for len(marks["1"]) > 0 {
		<-marks["1"]
	}
	onlyMark(t, marks[""], 'A', time.Second)
	onlyMark(t, marks["2"], 'C', time.Second)
	if len(marks["1"]) > 0 {
		t.Fatal("the ended stream still sends pictures")
	}
	if gone := a.get("/stats?stream=1"); gone["peerCount"] != 0.0 || gone["videoPackets"] != 0.0 || gone["sourceEnded"] != false {
		t.Fatalf("stats of an ended stream: %v", gone)
	}
	if status, _ := a.post("/peer/answer", map[string]any{"stream": "1", "id": "310", "sdp": "x"}); status != 500 {
		t.Fatalf("answer for an ended stream: status %d, want 500", status)
	}
}

func TestEachStreamHasItsOwnEncoder(t *testing.T) {
	fake := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\nexec sleep 30\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FFMPEG_PATH", fake)
	a := newTestAPI(t)
	runs := func(name string) string {
		stream, err := a.sidecar.find(name)
		if err != nil {
			return "no stream"
		}
		stream.ffmpegLock.Lock()
		defer stream.ffmpegLock.Unlock()
		if stream.ffmpeg == nil {
			return "stopped"
		}
		return stream.source
	}
	want := func(def, one, two string) {
		t.Helper()
		if got := [3]string{runs(""), runs("1"), runs("2")}; got != [3]string{def, one, two} {
			t.Fatalf("sources %v, want %v", got, [3]string{def, one, two})
		}
	}

	a.post("/source", map[string]any{"source": "old.mp4"})
	a.post("/source", map[string]any{"stream": "1", "source": "one.mp4"})
	a.post("/source", map[string]any{"stream": "2", "source": "two.mp4"})
	want("old.mp4", "one.mp4", "two.mp4")
	a.post("/source", map[string]any{"stream": "1", "source": "next.mp4"})
	want("old.mp4", "next.mp4", "two.mp4")
	// An older backend stops its one stream without any body
	if status, text := a.post("/source/stop", nil); status != 200 {
		t.Fatalf("stop without a body: %d %s", status, text)
	}
	want("stopped", "next.mp4", "two.mp4")
	a.post("/source/stop", map[string]any{"stream": "2"})
	want("stopped", "next.mp4", "stopped")
	a.post("/stream/close", map[string]any{"all": true})
	want("no stream", "no stream", "no stream")
	// ... and the old way still works afterwards
	a.post("/source", map[string]any{"source": "old.mp4"})
	want("old.mp4", "no stream", "no stream")
}

// An ended stream must give everything back, also when a viewer is joining right then.
func TestEndedStreamLeavesNothingBehind(t *testing.T) {
	a := newTestAPI(t)
	before := runtime.NumGoroutine()
	for i := 0; i < 5; i++ {
		id := strconv.Itoa(i)
		stream, err := a.sidecar.open(id)
		if err != nil {
			t.Fatal(err)
		}
		joined := make(chan error, 1)
		go func() {
			_, err := stream.CreatePeer("310")
			joined <- err
		}()
		time.Sleep(20 * time.Millisecond) // still gathering: the STUN server never answers
		a.sidecar.close(id)
		stream.StartFFmpeg("late.mp4", "", 0, 0, 0, "", false, 100, "")
		stream.StopSource()
		if err := <-joined; !errors.Is(err, errStreamClosed) {
			t.Fatalf("viewer of an ended stream: err=%v, want %v", err, errStreamClosed)
		}
		if len(stream.peers) != 0 || stream.ffmpeg != nil {
			t.Fatalf("left behind: %d viewers, encoder %v", len(stream.peers), stream.ffmpeg)
		}
	}
	http.DefaultClient.CloseIdleConnections()
	for deadline := time.Now().Add(10 * time.Second); runtime.NumGoroutine() > before; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<16)
			t.Fatalf("%d goroutines, %d before:\n%s", runtime.NumGoroutine(), before, buf[:runtime.Stack(buf, true)])
		}
	}
}

// Without the check the viewer got an offer without addresses and status 200.
func TestFullPortRangeIsAnError(t *testing.T) {
	a := newTestAPI(t)
	first := freeRange(t, 4)
	t.Setenv("ICE_UDP_PORT_MIN", strconv.Itoa(first))
	t.Setenv("ICE_UDP_PORT_MAX", strconv.Itoa(first+3))
	// A viewer needs two here: its own address and one STUN server
	var held []*net.UDPConn
	for i := 0; i < 3; i++ {
		conn, err := net.ListenUDP("udp4", &net.UDPAddr{Port: first + i})
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, conn)
	}
	status, text := a.post("/peer/create", map[string]any{"stream": "1", "id": "1"})
	if status != 503 || !strings.Contains(text, "needs 2 and only 1 of "+strconv.Itoa(first)) {
		t.Fatalf("full range: %d %s", status, text)
	}
	for _, conn := range held {
		conn.Close()
	}
	if status, text = a.post("/peer/create", map[string]any{"stream": "1", "id": "1"}); status != 200 || !strings.Contains(text, "candidate:") {
		t.Fatalf("free range: %d %s", status, text)
	}
}

// freeRange finds n free UDP ports in a row.
func freeRange(t *testing.T, n int) int {
	t.Helper()
	for first := 40000; first < 60000; first += n {
		if checkFreePorts(first, first+n-1, n) == nil {
			return first
		}
	}
	t.Fatal("no free port range")
	return 0
}

func TestVersionTellsTheBackendAboutStreams(t *testing.T) {
	a := newTestAPI(t)
	if v := a.get("/version"); v["multiStream"] != true || v["version"] != Version {
		t.Fatalf("/version = %v", v)
	}
	if h := a.get("/health"); h["status"] != "ok" || h["startedAt"].(float64) <= 0 || h["videoPort"].(float64) <= 0 {
		t.Fatalf("/health = %v", h)
	}
}
