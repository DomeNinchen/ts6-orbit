package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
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
	"github.com/pion/stun/v4"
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
		if stream != "" {
			a.post("/stream/open", map[string]any{"stream": stream})
		}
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
	// A viewer who joins too late must not bring the stream back
	for _, path := range []string{"/peer/create", "/peer/answer", "/source"} {
		if status, text := a.post(path, map[string]any{"stream": "1", "id": "310"}); status != 500 || !strings.Contains(text, "not open") {
			t.Fatalf("%s for an ended stream: %d %s", path, status, text)
		}
	}
	if named := a.get("/stats")["streams"].(map[string]any); len(named) != 1 {
		t.Fatalf("/stats lists %v, want stream 2 only", named)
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

	a.post("/stream/open", map[string]any{"stream": "1"})
	a.post("/stream/open", map[string]any{"stream": "2"})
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
	a.post("/stream/open", map[string]any{"stream": "1"}) // opened anew: nothing of the old one is left
	want("stopped", "stopped", "stopped")
	a.post("/stream/close", map[string]any{"all": true})
	if n := len(a.sidecar.streams); n != 0 {
		t.Fatalf("%d streams left", n)
	}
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

// Once all ports were taken, a viewer got status 200 and an offer nobody outside could connect to.
func TestFullPortRangeIsAnError(t *testing.T) {
	stunServer := localSTUN(t)
	a := newTestAPI(t)
	t.Setenv("STUN_SERVERS", strings.Repeat(stunServer+",", 2)+stunServer)
	const size, viewers = 12, 40
	first := freeRange(t, size)
	t.Setenv("ICE_UDP_PORT_MIN", strconv.Itoa(first))
	t.Setenv("ICE_UDP_PORT_MAX", strconv.Itoa(first+size-1))
	a.post("/stream/open", map[string]any{"stream": "1"})
	join := func(id int) (int, string) {
		return a.post("/peer/create", map[string]any{"stream": "1", "id": strconv.Itoa(id)})
	}
	leave := func(id int) { a.post("/peer/close", map[string]any{"stream": "1", "id": strconv.Itoa(id)}) }

	// Far more than fit, all at the same moment: each gets a usable address or the reason why not
	type answer struct {
		status int
		text   string
	}
	answers := make(chan answer, viewers)
	for id := range viewers {
		go func() {
			status, text := join(id)
			answers <- answer{status, text}
		}()
	}
	accepted := 0
	for range viewers {
		switch got := <-answers; {
		case got.status == 200 && strings.Contains(got.text, "typ srflx"):
			accepted++
		case got.status != 503 || !strings.Contains(got.text, fmt.Sprintf("every port of %d-%d is taken", first, first+size-1)):
			t.Errorf("status %d: %.300s", got.status, got.text)
		}
	}
	// One of the three STUN ports is enough, so a viewer who gets no more is not turned away
	if accepted < 2 || accepted > size {
		t.Fatalf("%d of %d viewers accepted on %d ports", accepted, viewers, size)
	}
	// All ports come back, from those who leave and those who were refused
	for id := range viewers {
		leave(id)
	}
	if status, text := join(viewers); status != 200 || strings.Count(text, "typ srflx") == 0 {
		t.Fatalf("after all have left: %d %s", status, text)
	}
}

func TestReachableFromOutside(t *testing.T) {
	candidate := func(ip, kind string) string {
		return "v=0\r\na=candidate:1 1 udp 1 " + ip + " 50000 typ " + kind + "\r\n"
	}
	for sdp, want := range map[string]bool{
		"v=0\r\n":                         false,
		candidate("172.18.0.2", "host"):   false,
		candidate("172.18.0.2", "srflx"):  true,
		candidate("192.168.1.10", "host"): false,
		candidate("203.0.113.5", "host"):  true,
		candidate("fe80::1", "host"):      false,
		candidate("2001:db8::1", "host"):  true,
	} {
		if got := reachableFromOutside(sdp); got != want {
			t.Errorf("%q: %v, want %v", sdp, got, want)
		}
	}
	t.Setenv("ICE_ANNOUNCE_IPS", "192.168.1.10, 192.168.1.11")
	announced := candidate("172.18.0.2", "srflx") + candidate("192.168.1.10", "host")
	if reachableFromOutside(announced) || !reachableFromOutside(announced+candidate("192.168.1.11", "host")) {
		t.Error("every announced address has to be in the offer")
	}
}

// localSTUN answers binding requests like a public STUN server.
func localSTUN(t *testing.T) string {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := conn.ReadFromUDP(buf)
			if err != nil {
				return
			}
			msg := &stun.Message{Raw: append([]byte{}, buf[:n]...)}
			if msg.Decode() != nil {
				continue
			}
			if res, err := stun.Build(msg, stun.BindingSuccess, &stun.XORMappedAddress{IP: from.IP, Port: from.Port}); err == nil {
				conn.WriteToUDP(res.Raw, from)
			}
		}
	}()
	return "stun:" + conn.LocalAddr().String()
}

// freeRange finds n free UDP ports in a row.
func freeRange(t *testing.T, n int) int {
	t.Helper()
	for first := 40000; first < 60000; first += n {
		free := 0
		for port := first; port < first+n; port++ {
			if conn, err := net.ListenUDP("udp", &net.UDPAddr{Port: port}); err == nil {
				conn.Close()
				free++
			}
		}
		if free == n {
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
