package main

import (
	"testing"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// A real viewer (a second pion PeerConnection in this process, with pion's
// default interceptors, which send receiver reports once a second) loses three
// video packets on the way. /stats must show those three for the video track
// only, from the viewer's own reports, and jitter for both tracks.
func TestStatsShowViewerReceiverReports(t *testing.T) {
	t.Setenv("STUN_SERVERS", "stun:127.0.0.1:1")
	s := NewStream("")
	offer, err := s.CreatePeer("rr-test")
	if err != nil {
		t.Fatal(err)
	}
	defer s.ClosePeer("rr-test")

	m := &webrtc.MediaEngine{}
	if err := m.RegisterDefaultCodecs(); err != nil {
		t.Fatal(err)
	}
	reg := &interceptor.Registry{}
	if err := webrtc.RegisterDefaultInterceptors(m, reg); err != nil {
		t.Fatal(err)
	}
	rx, err := webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(reg)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer rx.Close()
	// Reading the tracks runs the received packets through the report interceptor.
	rx.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			if _, _, err := track.ReadRTP(); err != nil {
				return
			}
		}
	})

	if err := rx.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); err != nil {
		t.Fatal(err)
	}
	answer, err := rx.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(rx)
	if err := rx.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	<-gathered
	if ignored, err := s.SetAnswer("rr-test", rx.LocalDescription().SDP); err != nil || ignored != "" {
		t.Fatalf("answer not applied: err=%v ignored=%q", err, ignored)
	}

	s.peersLock.RLock()
	peer := s.peers["rr-test"]
	s.peersLock.RUnlock()
	deadline := time.Now().Add(10 * time.Second)
	for rx.ICEConnectionState() != webrtc.ICEConnectionStateConnected || peer.PC.ConnectionState() != webrtc.PeerConnectionStateConnected {
		if time.Now().After(deadline) {
			t.Fatalf("not connected: ice=%s", rx.ICEConnectionState())
		}
		time.Sleep(50 * time.Millisecond)
	}

	// Video 1000..1019 without 1005..1007, audio 2000..2019 complete. Timestamps
	// run ahead of the send times, so the viewer measures some jitter.
	for i := uint16(0); i < 20; i++ {
		if i < 5 || i > 7 {
			if err := peer.VideoTrack.WriteRTP(&rtp.Packet{
				Header:  rtp.Header{Version: 2, PayloadType: 96, SequenceNumber: 1000 + i, Timestamp: 90000 + uint32(i)*3000},
				Payload: []byte{0x10, 0x00, 0x00, 0x00, byte(i)},
			}); err != nil {
				t.Fatal(err)
			}
		}
		if err := peer.AudioTrack.WriteRTP(&rtp.Packet{
			Header:  rtp.Header{Version: 2, PayloadType: 111, SequenceNumber: 2000 + i, Timestamp: 48000 + uint32(i)*960},
			Payload: []byte{0xfc, byte(i)},
		}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Duration(i%4) * 5 * time.Millisecond)
	}

	var video, audio map[string]interface{}
	deadline = time.Now().Add(6 * time.Second)
	for {
		p := s.GetStats()["peers"].(map[string]interface{})["rr-test"].(map[string]interface{})
		video, audio = p["video"].(map[string]interface{}), p["audio"].(map[string]interface{})
		if video["reports"].(uint64) > 0 && audio["reports"].(uint64) > 0 && video["packetsLost"] == int32(3) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no matching receiver reports in /stats: video=%v audio=%v", video, audio)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if audio["packetsLost"] != int32(0) {
		t.Errorf("audio lost nothing, /stats says %v (video's report block counted for audio?)", audio["packetsLost"])
	}
	for kind, st := range map[string]map[string]interface{}{"video": video, "audio": audio} {
		j, ok := st["jitterMs"].(float64)
		if !ok || j <= 0 {
			t.Errorf("%s jitterMs = %v, want > 0", kind, st["jitterMs"])
		}
		if _, err := time.Parse(time.RFC3339Nano, st["lastReportAt"].(string)); err != nil {
			t.Errorf("%s lastReportAt: %v", kind, err)
		}
	}
	t.Logf("video=%v audio=%v", video, audio)

	// pion's viewer sends one report per track; libwebrtc (Chromium, likely the
	// TeamSpeak client) puts the blocks for both into one, which pion then
	// hands to both senders. Each must keep only its own block.
	ssrcOf := func(track *webrtc.TrackLocalStaticRTP) uint32 {
		for _, sender := range peer.PC.GetSenders() {
			if sender.Track() == track {
				return uint32(sender.GetParameters().Encodings[0].SSRC)
			}
		}
		t.Fatal("no sender for track")
		return 0
	}
	if err := rx.WriteRTCP([]rtcp.Packet{&rtcp.ReceiverReport{SSRC: 1, Reports: []rtcp.ReceptionReport{
		{SSRC: ssrcOf(peer.VideoTrack), TotalLost: 50},
		{SSRC: ssrcOf(peer.AudioTrack), TotalLost: 70},
	}}}); err != nil {
		t.Fatal(err)
	}
	// The viewer's own reports (3 and 0) come back every second, so look often.
	deadline = time.Now().Add(2 * time.Second)
	for {
		v, a := peer.VideoRR.snapshot()["packetsLost"], peer.AudioRR.snapshot()["packetsLost"]
		if v == int32(50) && a == int32(70) {
			break
		}
		if v == int32(70) || a == int32(50) {
			t.Fatalf("a block about the other track was taken: video=%v audio=%v", v, a)
		}
		if time.Now().After(deadline) {
			t.Fatalf("combined report not seen: video=%v audio=%v", v, a)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// Only blocks about the track's own SSRC count, from receiver and sender
// reports alike; jitter comes out in ms of the track's clock rate.
func TestReceiverReportRecord(t *testing.T) {
	rr := &receiverReport{clockRate: 48000}
	if got := rr.snapshot(); len(got) != 1 || got["reports"] != uint64(0) {
		t.Fatalf("before any report: %v", got)
	}
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	rr.record([]rtcp.Packet{
		&rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{
			{SSRC: 7, TotalLost: 99, FractionLost: 200, Jitter: 9999},
			{SSRC: 42, TotalLost: 5, FractionLost: 64, Jitter: 480},
		}},
		&rtcp.SourceDescription{},
	}, 42, now)
	got := rr.snapshot()
	if got["reports"] != uint64(1) || got["packetsLost"] != int32(5) || got["fractionLost"] != 0.25 || got["jitterMs"] != 10.0 {
		t.Fatalf("snapshot = %v", got)
	}
	if got["lastReportAt"] != "2026-11-30T12:00:00Z" {
		t.Fatalf("lastReportAt = %v", got["lastReportAt"])
	}

	rr.record([]rtcp.Packet{&rtcp.SenderReport{Reports: []rtcp.ReceptionReport{{SSRC: 42, TotalLost: 0xFFFFFE}}}}, 42, now)
	if got := rr.snapshot(); got["reports"] != uint64(2) || got["packetsLost"] != int32(-2) {
		t.Fatalf("after sender report with negative loss: %v", got)
	}

	rr.record([]rtcp.Packet{&rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{{SSRC: 7}}}}, 42, now)
	if got := rr.snapshot(); got["reports"] != uint64(2) {
		t.Fatalf("a report about another SSRC was counted: %v", got)
	}

	if got := (*receiverReport)(nil).snapshot(); got["reports"] != uint64(0) {
		t.Fatalf("nil snapshot = %v", got)
	}
}
