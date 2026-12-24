package main

import (
	"strings"
	"testing"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// gatherOffer returns the local SDP once ICE gathering has finished.
func gatherOffer(t *testing.T) string {
	t.Helper()
	se := webrtc.SettingEngine{}
	if err := applyAnnounceIPs(&se); err != nil {
		t.Fatal(err)
	}
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	if _, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo); err != nil {
		t.Fatal(err)
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	done := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-done
	return pc.LocalDescription().SDP
}

func TestAnnounceIPsAddsHostCandidate(t *testing.T) {
	t.Setenv("ICE_ANNOUNCE_IPS", " 192.0.2.10 ,")
	sdp := gatherOffer(t)
	if !strings.Contains(sdp, " 192.0.2.10 ") {
		t.Fatalf("announced IP missing from candidates:\n%s", sdp)
	}
}

func TestNoAnnounceIPsLeavesCandidatesAlone(t *testing.T) {
	t.Setenv("ICE_ANNOUNCE_IPS", "")
	if sdp := gatherOffer(t); strings.Contains(sdp, "192.0.2.10") {
		t.Fatalf("unexpected announced IP:\n%s", sdp)
	}
}

// The TeamSpeak 6 client (6.0.0-beta5 and later) never answers a sendrecv offer.
func TestViewerOfferIsSendOnly(t *testing.T) {
	t.Setenv("STUN_SERVERS", "stun:127.0.0.1:1")
	s := NewStream("")
	sdp, err := s.CreatePeer("send-only-test")
	if err != nil {
		t.Fatal(err)
	}
	defer s.ClosePeer("send-only-test")
	if strings.Contains(sdp, "a=sendrecv") || strings.Count(sdp, "a=sendonly") != 2 {
		t.Fatalf("want video and audio sendonly, got:\n%s", sdp)
	}
	if !strings.Contains(sdp, "m=video") || !strings.Contains(sdp, "m=audio") {
		t.Fatalf("offer must carry video and audio:\n%s", sdp)
	}
	if strings.Contains(sdp, "a=cryptex") {
		t.Fatalf("offer must not offer Cryptex (untested with the TS6 client):\n%s", sdp)
	}
}

func newTestRewriter() rtpRewriter {
	return rtpRewriter{advance: 3000, maxJump: 900_000}
}

// feed pushes count packets through the rewriter, stepping one 30fps frame on
// a 90kHz clock each time, and records what the receivers would see.
func feed(r *rtpRewriter, sent *[]rtp.Packet, count int, startSeq uint16, startTS uint32) {
	seq, ts := startSeq, startTS
	for i := 0; i < count; i++ {
		pkt := &rtp.Packet{Header: rtp.Header{SequenceNumber: seq, Timestamp: ts}}
		r.apply(pkt)
		*sent = append(*sent, *pkt)
		seq++
		ts += 3000
	}
}

func assertContinuous(t *testing.T, sent []rtp.Packet) {
	t.Helper()
	for i := 1; i < len(sent); i++ {
		if got, want := sent[i].SequenceNumber, sent[i-1].SequenceNumber+1; got != want {
			t.Errorf("packet %d: sequence number %d, want %d (a gap stalls the receiver)", i, got, want)
		}
		// uint32 arithmetic: a backwards step shows up as a huge delta
		if delta := sent[i].Timestamp - sent[i-1].Timestamp; delta == 0 || delta > 90_000 {
			t.Errorf("packet %d: timestamp moved by %d, want a small forward step", i, delta)
		}
	}
}

// A source switch restarts ffmpeg, which picks a fresh random sequence number
// and timestamp base. Receivers already attached to the track must not notice:
// if the numbering jumps, their jitter buffer discards everything and the
// player goes black while the connection stays up.
func TestRewriterKeepsNumberingContinuousAcrossSourceSwitch(t *testing.T) {
	r := newTestRewriter()

	var sent []rtp.Packet
	feed(&r, &sent, 3, 5000, 1_000_000)
	// ffmpeg restarts with bases that deliberately run backwards
	r.markNewSegment()
	feed(&r, &sent, 3, 9, 42)

	if len(sent) != 6 {
		t.Fatalf("expected 6 packets, got %d", len(sent))
	}
	assertContinuous(t, sent)
}

// Killing ffmpeg does not stop its last packets from arriving - they sit in the
// socket buffer and are read after the queues have been drained. Anchoring the
// new offset to whichever packet arrives first therefore anchors it to one of
// those stragglers, and the genuinely new source lands at the wrong offset.
// That is the bug the first version of this rewriter still had in production.
func TestRewriterIgnoresStragglersFromTheOldSource(t *testing.T) {
	r := newTestRewriter()

	var sent []rtp.Packet
	feed(&r, &sent, 3, 5000, 1_000_000)
	r.markNewSegment()
	// Two late packets from the source that was just killed, continuing its
	// timeline where it left off.
	feed(&r, &sent, 2, 5003, 1_009_000)
	// Only now does the new source start, far away on its own clock.
	feed(&r, &sent, 3, 40_000, 700_000_000)

	if len(sent) != 8 {
		t.Fatalf("expected 8 packets, got %d", len(sent))
	}
	assertContinuous(t, sent)

	// The stragglers belong to the old timeline and must not have been
	// shifted: they are still one frame apart from the packet before them.
	if delta := sent[3].Timestamp - sent[2].Timestamp; delta != 3000 {
		t.Errorf("first straggler moved by %d, want the original 3000", delta)
	}
}

// Without a switch the rewriter must not disturb the timeline: spacing between
// packets has to survive untouched, or playback speed changes.
func TestRewriterPreservesSpacingWithinOneSource(t *testing.T) {
	r := newTestRewriter()

	first := &rtp.Packet{Header: rtp.Header{SequenceNumber: 100, Timestamp: 7_000}}
	second := &rtp.Packet{Header: rtp.Header{SequenceNumber: 101, Timestamp: 10_000}}
	r.apply(first)
	r.apply(second)

	if delta := second.Timestamp - first.Timestamp; delta != 3_000 {
		t.Errorf("spacing changed to %d, want the original 3000", delta)
	}
}

// An answer the sidecar does not apply must say why, or a viewer stuck at
// "Connecting..." leaves no trace in the backend's Stream Signaling Debug log.
func TestSetAnswerReportsWhetherItWasApplied(t *testing.T) {
	t.Setenv("STUN_SERVERS", "stun:127.0.0.1:1")
	s := NewStream("")
	offer, err := s.CreatePeer("answer-test")
	if err != nil {
		t.Fatal(err)
	}
	defer s.ClosePeer("answer-test")

	rx, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer rx.Close()
	if err := rx.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); err != nil {
		t.Fatal(err)
	}
	answer, err := rx.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}

	if ignored, err := s.SetAnswer("answer-test", answer.SDP); err != nil || ignored != "" {
		t.Fatalf("first answer: err=%v ignored=%q, want applied", err, ignored)
	}
	if ignored, err := s.SetAnswer("answer-test", answer.SDP); err != nil || ignored != "duplicate answer" {
		t.Fatalf("second answer: err=%v ignored=%q, want duplicate answer", err, ignored)
	}
	s.peers["answer-test"].PC.Close()
	if ignored, err := s.SetAnswer("answer-test", answer.SDP); err != nil || ignored != "signaling state closed" {
		t.Fatalf("closed peer: err=%v ignored=%q, want signaling state closed", err, ignored)
	}
	if _, err := s.SetAnswer("no-such-peer", answer.SDP); err == nil {
		t.Fatal("unknown peer: want an error")
	}
}
