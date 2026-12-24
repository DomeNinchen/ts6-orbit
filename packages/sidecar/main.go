package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/intervalpli"
	"github.com/pion/logging"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/transport/v5/stdnet"
	"github.com/pion/webrtc/v4"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
)

// Every new viewer connection waits until each server answered or timed out
// (~5 s), so only servers that answer belong here: the eight fixed IPs listed
// before 2.5.1 never answered (measured 2026-11-28, issue #467).
var defaultStunServers = []string{
	"stun:stun.l.google.com:19302",
	"stun:stun1.l.google.com:19302",
	"stun:stun.cloudflare.com:3478",
}

func getStunServers() []string {
	if env := os.Getenv("STUN_SERVERS"); env != "" {
		return strings.Split(env, ",")
	}
	return defaultStunServers
}

// iceMaxBindingRequests is how many unanswered connectivity checks a candidate
// pair gets before it counts as failed (pion's default is 7). pion runs one
// check round per trickled remote candidate, so a TeamSpeak client that sends
// its public candidate followed by a burst of TCP candidates used up all 7 in
// ~0.1 s, before its own first packet opened the viewer's NAT; the pair was
// then never checked again and the viewer stayed at "Connecting...". At the
// regular 200 ms check interval 50 keeps a pair alive for ~10 s.
var iceMaxBindingRequests uint16 = 50

func announcedIPs() (ips []string) {
	for _, ip := range strings.Split(os.Getenv("ICE_ANNOUNCE_IPS"), ",") {
		if ip = strings.TrimSpace(ip); ip != "" {
			ips = append(ips, ip)
		}
	}
	return ips
}

// applyAnnounceIPs adds ICE_ANNOUNCE_IPS as extra host candidates. Inside a
// container the sidecar only sees its bridge IP, and STUN only finds the
// router's public IP - neither reaches a viewer on the same LAN as the host,
// so the host's own address has to be given by hand.
func applyAnnounceIPs(se *webrtc.SettingEngine) error {
	ips := announcedIPs()
	if len(ips) == 0 {
		return nil
	}
	log.Printf("[ICE] Announcing extra host candidates: %v", ips)
	if err := se.SetICEAddressRewriteRules(webrtc.ICEAddressRewriteRule{
		External:        ips,
		AsCandidateType: webrtc.ICECandidateTypeHost,
		// Append keeps the bridge-IP candidate for viewers on the Docker network.
		Mode: webrtc.ICEAddressRewriteAppend,
	}); err != nil {
		return fmt.Errorf("ICE_ANNOUNCE_IPS: %w", err)
	}
	return nil
}

func envOrDefault(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envIntOrDefault(key string, def int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func getFfmpegPath() string {
	return envOrDefault("FFMPEG_PATH", "ffmpeg")
}

// parseBitrateKbps parses ffmpeg-style bitrate strings ("4500k", "20000K",
// or a bare number already in kbps) into kbps. Returns 0 if unparseable.
func parseBitrateKbps(s string) int {
	s = strings.TrimSpace(s)
	s = strings.TrimSuffix(strings.TrimSuffix(s, "k"), "K")
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0
	}
	return n
}

// videoBufsize picks the VP8 rate-control buffer size for a given target
// bitrate. A fixed 500k default was fine at 1500-4500k, but at higher
// bitrates it's only tens of milliseconds of headroom -- far too tight,
// forcing the encoder into an overly strict per-frame rate constraint that
// capped actual quality well below what the target bitrate should allow
// (confirmed on the vserver: 10k/15k/20k all looked the same as ~4.5k).
// Scale it to ~2x the target bitrate instead, unless explicitly overridden.
func videoBufsize(vBitrate string) string {
	if v := os.Getenv("VIDEO_BUFSIZE"); v != "" {
		return v
	}
	if kbps := parseBitrateKbps(vBitrate); kbps > 0 {
		return fmt.Sprintf("%dk", kbps*2)
	}
	return "500k"
}

func debugLogsEnabled() bool {
	return os.Getenv("SIDECAR_DEBUG_LOGS") == "1"
}

func debugf(format string, args ...any) {
	if debugLogsEnabled() {
		// The whole line, so errors and other values printed with %v are cleaned as well.
		log.Print(logSafe(fmt.Sprintf(format, args...)))
	}
}

// logSafe replaces control characters (line breaks, escape sequences, ...) with "?" in text that came in
// over the API, so a peer id or source URL cannot start a forged log line of its own.
func logSafe(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return '?'
		}
		return r
	}, s)
	// Already gone after the Map; spelled out because this is the form code scanners recognise as cleaned.
	s = strings.ReplaceAll(s, "\n", "")
	return strings.ReplaceAll(s, "\r", "")
}

// NTP epoch offset: seconds between 1900-01-01 and 1970-01-01
const ntpEpochOffset = 2208988800

func toNTPTime(t time.Time) uint64 {
	secs := uint64(t.Unix()) + ntpEpochOffset
	frac := uint64(t.Nanosecond()) * (1 << 32) / 1e9
	return secs<<32 | frac
}

func isVP8KeyframeStart(payload []byte) bool {
	if len(payload) < 2 {
		return false
	}
	i := 0

	// VP8 payload descriptor
	b0 := payload[i]
	x := (b0 & 0x80) != 0
	s := (b0 & 0x10) != 0
	pid := b0 & 0x0F
	i++

	if !s || pid != 0 {
		return false
	}

	if x {
		if len(payload) <= i {
			return false
		}
		ext := payload[i]
		i++

		if (ext & 0x80) != 0 {
			if len(payload) <= i {
				return false
			}

			// M bit => 16-bit PictureID, else 8-bit
			if (payload[i] & 0x80) != 0 {
				i += 2
			} else {
				i += 1
			}
		}

		// L: TL0PICIDX present
		if (ext & 0x40) != 0 {
			i += 1
		}

		// T or K => one extra octet
		if (ext&0x20) != 0 || (ext&0x10) != 0 {
			i += 1
		}
	}
	if len(payload) <= i {
		return false
	}
	// VP8 frame tag: bit 0 == frame type
	// 0 = keyframe, 1 = interframe
	return (payload[i] & 0x01) == 0
}

func rtpElapsed(ts, base, clockRate uint32) time.Duration {
	return time.Duration((uint64(ts-base) * uint64(time.Second)) / uint64(clockRate))
}

func smoothDuration(prev, sample time.Duration) time.Duration {
	if prev <= 0 {
		return sample
	}
	return (prev*9 + sample) / 10
}

func maxDuration(a, b time.Duration) time.Duration {
	if a > b {
		return a
	}
	return b
}

// rtpRewriter gives one outgoing track a single, unbroken RTP numbering even
// though the media behind it comes from a series of ffmpeg processes.
//
// Every source switch starts a fresh ffmpeg, and ffmpeg picks a new random
// sequence number and timestamp base each time. Forwarding those straight
// through is what left already-connected viewers with a black, silent player:
// their connection stayed up, but on an established SSRC the sequence numbers
// suddenly jumped backwards and the timestamps bore no relation to what came
// before, so the browser's jitter buffer discarded everything. Only rejoining
// helped, because that negotiated a fresh stream.
//
// So sequence numbers are re-issued from our own counter, and timestamps are
// shifted by a per-segment offset that continues just after whatever was last
// sent. Deliberately uint32/uint16 arithmetic: the wraparound is exactly the
// behaviour RTP wants.
type rtpRewriter struct {
	seq       uint16
	tsOffset  uint32
	lastOutTS uint32
	lastInTS  uint32
	advance   uint32 // gap inserted between two sources, in clock units
	maxJump   uint32 // an incoming step larger than this means a new source
	started   bool
	armed     bool // a switch was signalled; re-anchor at the next real break
}

func (r *rtpRewriter) apply(pkt *rtp.Packet) {
	switch {
	case !r.started:
		r.started = true
		r.tsOffset = 0
		r.seq = pkt.SequenceNumber
	case r.armed && r.isNewSource(pkt.Timestamp):
		// Resume one step after the last timestamp the viewer saw, so the
		// timeline moves forward across the cut instead of jumping.
		r.tsOffset = r.lastOutTS + r.advance - pkt.Timestamp
		r.armed = false
	}

	r.lastInTS = pkt.Timestamp
	r.lastOutTS = pkt.Timestamp + r.tsOffset
	pkt.Timestamp = r.lastOutTS
	pkt.SequenceNumber = r.seq
	r.seq++
}

// isNewSource reports whether this packet breaks the incoming timeline.
//
// Killing ffmpeg does not stop its last packets arriving: they sit in the
// socket buffer and are read after the queues have been drained. Anchoring the
// new offset to whichever packet happens to come first would therefore anchor
// it to one of those stragglers, and the genuinely new source would then land
// at the wrong offset - which is exactly the black screen this all started
// with. Stragglers continue the old timeline in small steps, so waiting for a
// real break tells the two apart. Unsigned arithmetic on purpose: a backwards
// jump shows up as a very large forward delta.
func (r *rtpRewriter) isNewSource(ts uint32) bool {
	return ts-r.lastInTS > r.maxJump
}

func (r *rtpRewriter) markNewSegment() {
	if r.started {
		r.armed = true
	}
}

// markNewRTPSegment tells both rewriters that a source switch just happened,
// so they re-anchor their timestamp offset at the next break in the timeline.
func (s *Stream) markNewRTPSegment() {
	s.rewriteMu.Lock()
	defer s.rewriteMu.Unlock()

	s.videoRewrite.markNewSegment()
	s.audioRewrite.markNewSegment()
}

func (s *Stream) resetSyncTiming() {
	s.timingMu.Lock()
	defer s.timingMu.Unlock()

	s.streamBaseWall = time.Time{}
	s.streamBaseSet = false
	s.videoTiming = TrackTiming{}
	s.audioTiming = TrackTiming{}
}

func (s *Stream) drainRTPQueues() {
	for _, queue := range []chan *rtp.Packet{s.videoQueue, s.audioQueue} {
		for open := true; open; {
			select {
			case _, open = <-queue:
			default:
				open = false
			}
		}
	}
}

func (s *Stream) resetPeerStreamState() {
	s.peersLock.RLock()
	defer s.peersLock.RUnlock()

	for _, peer := range s.peers {
		peer.mu.Lock()
		peer.Started = false
		peer.mu.Unlock()
	}
}

func (s *Stream) computeTrackDelay(kind string, ts uint32, now time.Time) time.Duration {
	s.timingMu.Lock()
	defer s.timingMu.Unlock()

	if !s.streamBaseSet {
		s.streamBaseSet = true
		s.streamBaseWall = now
	}

	var current *TrackTiming
	var other *TrackTiming
	var clockRate uint32

	switch kind {
	case "video":
		current = &s.videoTiming
		other = &s.audioTiming
		clockRate = 90000
	case "audio":
		current = &s.audioTiming
		other = &s.videoTiming
		clockRate = 48000
	default:
		return 0
	}

	if !current.initialized {
		current.initialized = true
		current.baseRTP = ts
	}

	mediaElapsed := rtpElapsed(ts, current.baseRTP, clockRate)
	expectedWall := s.streamBaseWall.Add(mediaElapsed)

	observedLatency := now.Sub(expectedWall)
	if observedLatency < 0 {
		observedLatency = 0
	}
	// A single bad RTP timestamp (source discontinuity, PTS reset) can
	// otherwise produce an enormous one-off observedLatency sample; letting
	// it into the smoothed average would keep dragging the target delay up
	// for many frames afterward (9:1 EMA decays slowly), stalling this
	// track's forwarder and overflowing its queue. Clamp before smoothing.
	if observedLatency > s.maxTrackDelay {
		observedLatency = s.maxTrackDelay
	}

	current.latency = smoothDuration(current.latency, observedLatency)

	targetLatency := current.latency
	if other.initialized {
		targetLatency = maxDuration(targetLatency, other.latency)
	}

	targetWall := expectedWall.Add(targetLatency).Add(s.syncBuffer)
	if kind == "video" {
		targetWall = targetWall.Add(s.videoBias)
	}

	delay := targetWall.Sub(now)
	if delay < 0 {
		return 0
	}
	// Belt-and-suspenders: never actually sleep longer than the clamp above
	// would imply, even if syncBuffer/videoBias push targetWall out further.
	if delay > s.maxTrackDelay {
		delay = s.maxTrackDelay
	}

	return delay
}

func cloneRTPPacket(src *rtp.Packet) *rtp.Packet {
	raw, err := src.Marshal()
	if err != nil {
		return nil
	}

	dst := &rtp.Packet{}
	if err := dst.Unmarshal(raw); err != nil {
		return nil
	}

	return dst
}

type TrackTiming struct {
	initialized bool
	baseRTP     uint32
	latency     time.Duration
}

type createInFlight struct {
	done chan struct{}
	sdp  string
	err  error
}

type Peer struct {
	ID         string
	PC         *webrtc.PeerConnection
	VideoTrack *webrtc.TrackLocalStaticRTP
	AudioTrack *webrtc.TrackLocalStaticRTP
	VideoSSRC  uint32
	AudioSSRC  uint32
	Active     bool
	Started    bool
	mu         sync.Mutex
	stopSR     chan struct{}
	// What the viewer's RTCP receiver reports say about each track (drainRTCP).
	VideoRR *receiverReport
	AudioRR *receiverReport
}

// deactivate stops forwarding to the peer. Active is read under mu by the RTP
// forwarders and the ICE callback, so it is written under mu too; mu is let go
// before PC.Close, whose state change callback takes it again.
func (p *Peer) deactivate() {
	p.mu.Lock()
	p.Active = false
	p.mu.Unlock()
}

// Stream is one running video: its source, encoder, RTP sockets, timing and viewers.
type Stream struct {
	// What the backend calls it; empty for the default stream of a backend that names none.
	id string
	// Set by Stop for good; written under ffmpegLock and peersLock, so either is enough to read it.
	closed bool

	peers     map[string]*Peer
	peersLock sync.RWMutex
	creating  map[string]*createInFlight

	videoPort int
	audioPort int
	videoConn *net.UDPConn
	audioConn *net.UDPConn

	ffmpeg     *exec.Cmd
	ffmpegLock sync.Mutex
	// ffmpeg exited by itself (source ended or unreachable), not stopped or replaced
	// by us; guarded by ffmpegLock. The backend polls it via /stats to re-open a live source.
	sourceEnded bool
	source      string
	running     atomic.Bool

	// Atomic timestamps for RTCP Sender Report generation. These hold the
	// REWRITTEN timestamps actually put on the wire (see rtpRewriter), not
	// what ffmpeg produced - a Sender Report has to describe the stream the
	// receiver is really getting, or lip sync drifts.
	lastVideoRTPTs  uint64 // atomic: latest video RTP timestamp sent
	lastAudioRTPTs  uint64 // atomic: latest audio RTP timestamp sent
	videoPktCount   uint64 // atomic
	videOctetCount  uint64 // atomic
	audioPktCount   uint64 // atomic
	audioOctetCount uint64 // atomic

	videoQueue chan *rtp.Packet
	audioQueue chan *rtp.Packet

	// Outgoing RTP numbering, kept continuous across source switches
	rewriteMu    sync.Mutex
	videoRewrite rtpRewriter
	audioRewrite rtpRewriter

	// Stream pacing / A/V alignment state
	timingMu       sync.Mutex
	streamBaseWall time.Time
	streamBaseSet  bool
	videoTiming    TrackTiming
	audioTiming    TrackTiming
	syncBuffer     time.Duration
	videoBias      time.Duration
	maxTrackDelay  time.Duration
}

func NewStream(id string) *Stream {
	return &Stream{
		id:       id,
		peers:    make(map[string]*Peer),
		creating: make(map[string]*createInFlight),
		// advance: one frame at 30fps on the 90kHz video clock, one 20ms Opus
		// frame on the 48kHz audio clock - just enough to keep the timeline
		// moving forward across a source switch.
		// maxJump: ten seconds on either clock. One source never steps that
		// far at once, a freshly started ffmpeg almost always does.
		videoRewrite:  rtpRewriter{advance: 3000, maxJump: 900_000},
		audioRewrite:  rtpRewriter{advance: 960, maxJump: 480_000},
		syncBuffer:    time.Duration(envIntOrDefault("SYNC_PLAYOUT_BUFFER_MS", 50)) * time.Millisecond,
		videoBias:     time.Duration(envIntOrDefault("SYNC_VIDEO_BIAS_MS", 0)) * time.Millisecond,
		maxTrackDelay: time.Duration(envIntOrDefault("SYNC_MAX_DELAY_MS", 500)) * time.Millisecond,
		videoQueue:    make(chan *rtp.Packet, envIntOrDefault("VIDEO_QUEUE_SIZE", 1024)),
		audioQueue:    make(chan *rtp.Packet, envIntOrDefault("AUDIO_QUEUE_SIZE", 2048)),
	}
}

func (s *Stream) StartRTP() error {
	var err error

	s.videoConn, err = net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		return fmt.Errorf("bind video UDP: %w", err)
	}
	_ = s.videoConn.SetReadBuffer(envIntOrDefault("VIDEO_RTP_READ_BUFFER", 4*1024*1024))
	s.videoPort = s.videoConn.LocalAddr().(*net.UDPAddr).Port

	s.audioConn, err = net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		return fmt.Errorf("bind audio UDP: %w", err)
	}
	_ = s.audioConn.SetReadBuffer(envIntOrDefault("AUDIO_RTP_READ_BUFFER", 1*1024*1024))
	s.audioPort = s.audioConn.LocalAddr().(*net.UDPAddr).Port

	log.Printf("[RTP] %sVideo port: %d, Audio port: %d", s.logName(), s.videoPort, s.audioPort)
	s.running.Store(true)

	go s.readVideoRTP()
	go s.readAudioRTP()
	go s.processVideoRTP()
	go s.processAudioRTP()

	return nil
}

func (s *Stream) readVideoRTP() {
	defer close(s.videoQueue) // ends processVideoRTP
	buf := make([]byte, 1500)
	pkt := &rtp.Packet{}
	count := 0

	for s.running.Load() {
		n, err := s.videoConn.Read(buf)
		if err != nil {
			if s.running.Load() {
				log.Printf("[RTP] Video read error: %v", err)
			}
			return
		}

		if err := pkt.Unmarshal(buf[:n]); err != nil {
			continue
		}

		// The timestamp for Sender Reports is recorded in processVideoRTP,
		// after rewriting - what ffmpeg emits here is not what goes on the wire.
		atomic.AddUint64(&s.videoPktCount, 1)
		atomic.AddUint64(&s.videOctetCount, uint64(len(pkt.Payload)))

		count++
		if count <= 3 || count%600 == 0 {
			debugf("[VIDEO] #%d ts=%d (%.3fs) marker=%v", count, pkt.Timestamp, float64(pkt.Timestamp)/90000.0, pkt.Marker)
		}

		cloned := cloneRTPPacket(pkt)
		if cloned == nil {
			continue
		}

		select {
		case s.videoQueue <- cloned:
		default:
			if count%120 == 0 {
				log.Printf("[VIDEO] queue full, dropping packet ts=%d", cloned.Timestamp)
			}
		}
	}
}

func (s *Stream) readAudioRTP() {
	defer close(s.audioQueue) // ends processAudioRTP
	buf := make([]byte, 1500)
	pkt := &rtp.Packet{}
	count := 0

	for s.running.Load() {
		n, err := s.audioConn.Read(buf)
		if err != nil {
			if s.running.Load() {
				log.Printf("[RTP] Audio read error: %v", err)
			}
			return
		}

		if err := pkt.Unmarshal(buf[:n]); err != nil {
			continue
		}

		// See readVideoRTP: the Sender Report timestamp is recorded after
		// rewriting, in processAudioRTP.
		atomic.AddUint64(&s.audioPktCount, 1)
		atomic.AddUint64(&s.audioOctetCount, uint64(len(pkt.Payload)))

		count++
		if count <= 3 || count%1000 == 0 {
			debugf("[AUDIO] #%d ts=%d (%.3fs)", count, pkt.Timestamp, float64(pkt.Timestamp)/48000.0)
		}

		cloned := cloneRTPPacket(pkt)
		if cloned == nil {
			continue
		}

		select {
		case s.audioQueue <- cloned:
		default:
			if count%200 == 0 {
				log.Printf("[AUDIO] queue full, dropping packet ts=%d", cloned.Timestamp)
			}
		}
	}
}

func (s *Stream) processVideoRTP() {
	var lastTS uint32
	haveTS := false

	for pkt := range s.videoQueue {
		if !haveTS || pkt.Timestamp != lastTS {
			now := time.Now()
			extraDelay := s.computeTrackDelay("video", pkt.Timestamp, now)
			if extraDelay > 0 {
				time.Sleep(extraDelay)
			}
			lastTS = pkt.Timestamp
			haveTS = true
		}

		// Pacing above works on ffmpeg's own per-source timeline, which
		// resetSyncTiming restarts on every switch. Only after that does the
		// packet get the continuous numbering the receivers actually see.
		s.rewriteMu.Lock()
		s.videoRewrite.apply(pkt)
		s.rewriteMu.Unlock()
		atomic.StoreUint64(&s.lastVideoRTPTs, uint64(pkt.Timestamp))

		s.peersLock.RLock()
		for _, peer := range s.peers {
			peer.mu.Lock()
			active := peer.Active
			started := peer.Started
			track := peer.VideoTrack

			if active && !started && isVP8KeyframeStart(pkt.Payload) {
				peer.Started = true
				started = true
				log.Printf("[Peer %s] First VP8 keyframe seen at ts=%d - opening stream gate", peer.ID, pkt.Timestamp)
			}

			peer.mu.Unlock()

			if active && started && track != nil {
				_ = track.WriteRTP(pkt)
			}
		}
		s.peersLock.RUnlock()
	}
}

func (s *Stream) processAudioRTP() {
	var lastTS uint32
	haveTS := false

	for pkt := range s.audioQueue {
		if !haveTS || pkt.Timestamp != lastTS {
			now := time.Now()
			extraDelay := s.computeTrackDelay("audio", pkt.Timestamp, now)
			if extraDelay > 0 {
				time.Sleep(extraDelay)
			}
			lastTS = pkt.Timestamp
			haveTS = true
		}

		s.rewriteMu.Lock()
		s.audioRewrite.apply(pkt)
		s.rewriteMu.Unlock()
		atomic.StoreUint64(&s.lastAudioRTPTs, uint64(pkt.Timestamp))

		s.peersLock.RLock()
		for _, peer := range s.peers {
			peer.mu.Lock()
			active := peer.Active
			started := peer.Started
			track := peer.AudioTrack
			peer.mu.Unlock()

			if active && started && track != nil {
				_ = track.WriteRTP(pkt)
			}
		}
		s.peersLock.RUnlock()
	}
}

func (s *Stream) CreatePeer(id string) (sdp string, err error) {
	name := s.peerName(id)
	s.peersLock.Lock()
	if s.closed {
		s.peersLock.Unlock()
		return "", errStreamClosed
	}

	// If a create for this ID is already in progress, wait for it FIRST.
	if inflight, exists := s.creating[id]; exists {
		s.peersLock.Unlock()
		debugf("[API] Waiting for in-flight peer creation: %s", id)
		<-inflight.done
		return inflight.sdp, inflight.err
	}

	// Reuse existing peer/offer only when no create is currently in flight.
	if existing, exists := s.peers[id]; exists {
		state := existing.PC.ICEConnectionState()
		if state != webrtc.ICEConnectionStateClosed &&
			state != webrtc.ICEConnectionStateFailed &&
			state != webrtc.ICEConnectionStateDisconnected {
			if ld := existing.PC.LocalDescription(); ld != nil {
				s.peersLock.Unlock()
				debugf("[API] Reusing existing peer offer: %s", id)
				return ld.SDP, nil
			}
		}
		// Closed before the new one is made, which may need just these ports
		existing.deactivate()
		close(existing.stopSR)
		existing.PC.Close()
		delete(s.peers, id)
	}

	inflight := &createInFlight{done: make(chan struct{})}
	s.creating[id] = inflight
	s.peersLock.Unlock()

	log.Printf("[API] Creating NEW peer: %s", name)

	defer func() {
		s.peersLock.Lock()
		inflight.sdp = sdp
		inflight.err = err
		delete(s.creating, id)
		close(inflight.done)
		s.peersLock.Unlock()
	}()

	iceServers := []webrtc.ICEServer{}

	for _, stun := range getStunServers() {
		iceServers = append(iceServers, webrtc.ICEServer{URLs: []string{stun}})
	}

	m := &webrtc.MediaEngine{}
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeVP8,
			ClockRate:   90000,
			SDPFmtpLine: "",
		},
		PayloadType: 96,
	}, webrtc.RTPCodecTypeVideo); err != nil {
		return "", err
	}
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:  webrtc.MimeTypeOpus,
			ClockRate: 48000,
			Channels:  2,
		},
		PayloadType: 111,
	}, webrtc.RTPCodecTypeAudio); err != nil {
		return "", err
	}

	i := &interceptor.Registry{}
	intervalPliFactory, err := intervalpli.NewReceiverInterceptor()
	if err != nil {
		return "", err
	}
	i.Add(intervalPliFactory)
	if err := webrtc.RegisterDefaultInterceptors(m, i); err != nil {
		return "", err
	}
	registerAudioNack(m)
	audioNack, err := newAudioNackResponder()
	if err != nil {
		return "", err
	}
	i.Add(audioNack)
	i.Add(audioNackCounterFactory{peerID: name})

	// Pin ICE candidate gathering to a fixed UDP range so it can actually be
	// firewalled -- the vserver's firewall only allows explicitly listed
	// ports; pion's default random ephemeral ports can't be opened one by one.
	se := webrtc.SettingEngine{}
	portMin := uint16(envIntOrDefault("ICE_UDP_PORT_MIN", 50000))
	portMax := uint16(envIntOrDefault("ICE_UDP_PORT_MAX", 50100))
	if err := se.SetEphemeralUDPPortRange(portMin, portMax); err != nil {
		return "", fmt.Errorf("set ICE UDP port range: %w", err)
	}
	std, err := stdnet.NewNet()
	if err != nil {
		return "", fmt.Errorf("list the network addresses: %w", err)
	}
	ports := &viewerNet{Net: std, portMin: int(portMin), portMax: int(portMax)}
	se.SetNet(ports)
	if err := applyAnnounceIPs(&se); err != nil {
		return "", err
	}
	se.SetICEMaxBindingRequests(iceMaxBindingRequests)
	if debugLogsEnabled() {
		lf := logging.NewDefaultLoggerFactory()
		lf.DefaultLogLevel = logging.LogLevelTrace
		se.LoggerFactory = lf
	}

	api := webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(i), webrtc.WithSettingEngine(se))

	pc, err := api.NewPeerConnection(webrtc.Configuration{
		ICEServers: iceServers,
		// pion/webrtc 4.2.29 offers Cryptex (RFC 9335) by default, 4.2.20 did not; keep the offer the
		// TS6 client is known to accept. Media stays SRTP-encrypted either way.
		RTPHeaderEncryptionPolicy: webrtc.RTPHeaderEncryptionPolicyDisable,
	})
	if err != nil {
		return "", fmt.Errorf("create PeerConnection: %w", err)
	}

	videoTrack, err := webrtc.NewTrackLocalStaticRTP(
		webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000},
		"video", "ts6-stream",
	)
	if err != nil {
		pc.Close()
		return "", err
	}

	audioTrack, err := webrtc.NewTrackLocalStaticRTP(
		webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2},
		"audio", "ts6-stream",
	)
	if err != nil {
		pc.Close()
		return "", err
	}

	// Send-only, not AddTrack's sendrecv: the TeamSpeak 6 client from 6.0.0-beta5 on
	// never answers an offer whose media is sendrecv, so "Watch Stream" gave up at once.
	sendOnly := webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly}
	videoRR, audioRR := newReceiverReport(videoTrack), newReceiverReport(audioTrack)
	for _, track := range []*webrtc.TrackLocalStaticRTP{videoTrack, audioTrack} {
		transceiver, err := pc.AddTransceiverFromTrack(track, sendOnly)
		if err != nil {
			pc.Close()
			return "", err
		}
		// The NACK responder from RegisterDefaultInterceptors only sees the
		// viewers' RTCP if somebody reads it; unread, every resend request was
		// ignored and each lost packet became a freeze until the next keyframe.
		// The receiver reports in the same RTCP give loss and jitter for /stats.
		rr := videoRR
		if track == audioTrack {
			rr = audioRR
		}
		go drainRTCP(transceiver.Sender(), rr)
	}

	peer := &Peer{
		ID:         name,
		PC:         pc,
		VideoTrack: videoTrack,
		AudioTrack: audioTrack,
		Active:     false,
		stopSR:     make(chan struct{}),
		VideoRR:    videoRR,
		AudioRR:    audioRR,
	}

	pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		log.Printf("[Peer %s] ICE: %s", name, state.String())
		switch state {
		case webrtc.ICEConnectionStateConnected:
			peer.mu.Lock()
			peer.Active = true
			peer.Started = false
			peer.mu.Unlock()
			// Resolve SSRCs NOW — they are only valid after negotiation
			for _, sender := range pc.GetSenders() {
				params := sender.GetParameters()
				if len(params.Encodings) > 0 {
					ssrc := uint32(params.Encodings[0].SSRC)
					if sender.Track() == videoTrack {
						peer.VideoSSRC = ssrc
						log.Printf("[Peer %s] Video SSRC resolved: %d", name, ssrc)
					} else if sender.Track() == audioTrack {
						peer.AudioSSRC = ssrc
						log.Printf("[Peer %s] Audio SSRC resolved: %d", name, ssrc)
					}
				}
			}
		case webrtc.ICEConnectionStateDisconnected, webrtc.ICEConnectionStateFailed, webrtc.ICEConnectionStateClosed:
			peer.mu.Lock()
			peer.Active = false
			peer.Started = false
			peer.mu.Unlock()
		}
	})

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		return "", fmt.Errorf("create offer: %w", err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		return "", fmt.Errorf("set local desc: %w", err)
	}

	gatherComplete := webrtc.GatheringCompletePromise(pc)
	<-gatherComplete
	if ports.missing.Load() && !reachableFromOutside(pc.LocalDescription().SDP) {
		pc.Close()
		return "", fmt.Errorf("%w: every port of %d-%d is taken (ICE_UDP_PORT_MIN, ICE_UDP_PORT_MAX)", errPortsFull, portMin, portMax)
	}

	s.peersLock.Lock()
	if s.closed { // ended while the addresses were being gathered
		s.peersLock.Unlock()
		pc.Close()
		return "", errStreamClosed
	}
	s.peers[id] = peer
	s.peersLock.Unlock()

	sdp = pc.LocalDescription().SDP
	return sdp, nil
}

// sendSenderReports periodically sends RTCP Sender Reports with synchronized
// NTP timestamps for both audio and video, enabling the browser to correlate
// the two RTP clocks and maintain lip-sync.
func (s *Stream) sendSenderReports(peer *Peer) {
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	cname := "ts6-stream"
	srCount := 0

	for {
		select {
		case <-peer.stopSR:
			return
		case <-ticker.C:
			peer.mu.Lock()
			active := peer.Active
			peer.mu.Unlock()
			if !active {
				continue
			}

			now := time.Now()
			ntpNow := toNTPTime(now)

			videoTs := uint32(atomic.LoadUint64(&s.lastVideoRTPTs))
			audioTs := uint32(atomic.LoadUint64(&s.lastAudioRTPTs))
			vidPkts := uint32(atomic.LoadUint64(&s.videoPktCount))
			vidOctets := uint32(atomic.LoadUint64(&s.videOctetCount))
			audPkts := uint32(atomic.LoadUint64(&s.audioPktCount))
			audOctets := uint32(atomic.LoadUint64(&s.audioOctetCount))

			if videoTs == 0 && audioTs == 0 {
				continue
			}

			srCount++

			// Send video SR + SDES
			if peer.VideoSSRC != 0 {
				err := peer.PC.WriteRTCP([]rtcp.Packet{
					&rtcp.SenderReport{
						SSRC:        peer.VideoSSRC,
						NTPTime:     ntpNow,
						RTPTime:     videoTs,
						PacketCount: vidPkts,
						OctetCount:  vidOctets,
					},
					&rtcp.SourceDescription{
						Chunks: []rtcp.SourceDescriptionChunk{{
							Source: peer.VideoSSRC,
							Items: []rtcp.SourceDescriptionItem{{
								Type: rtcp.SDESCNAME,
								Text: cname,
							}},
						}},
					},
				})
				if srCount <= 5 || srCount%30 == 0 {
					log.Printf("[SR] Peer %s video SR #%d ssrc=%d rtpTs=%d err=%v", peer.ID, srCount, peer.VideoSSRC, videoTs, err)
				}
			} else if srCount <= 5 {
				log.Printf("[SR] Peer %s video SSRC still 0 — skipping SR", peer.ID)
			}

			// Send audio SR + SDES with SAME NTP time and SAME CNAME
			if peer.AudioSSRC != 0 {
				err := peer.PC.WriteRTCP([]rtcp.Packet{
					&rtcp.SenderReport{
						SSRC:        peer.AudioSSRC,
						NTPTime:     ntpNow,
						RTPTime:     audioTs,
						PacketCount: audPkts,
						OctetCount:  audOctets,
					},
					&rtcp.SourceDescription{
						Chunks: []rtcp.SourceDescriptionChunk{{
							Source: peer.AudioSSRC,
							Items: []rtcp.SourceDescriptionItem{{
								Type: rtcp.SDESCNAME,
								Text: cname,
							}},
						}},
					},
				})
				if srCount <= 5 || srCount%30 == 0 {
					log.Printf("[SR] Peer %s audio SR #%d ssrc=%d rtpTs=%d err=%v", peer.ID, srCount, peer.AudioSSRC, audioTs, err)
				}
			} else if srCount <= 5 {
				log.Printf("[SR] Peer %s audio SSRC still 0 — skipping SR", peer.ID)
			}
		}
	}
}

// SetAnswer applies a viewer's answer. ignored is empty when it was applied;
// otherwise it says why not (duplicate, wrong signaling state), so the
// backend's "Stream Signaling Debug" log can show it.
func (s *Stream) SetAnswer(id, sdp string) (ignored string, err error) {
	s.peersLock.RLock()
	peer, exists := s.peers[id]
	s.peersLock.RUnlock()
	if !exists {
		return "", fmt.Errorf("peer %s not found", id)
	}

	peer.mu.Lock()
	defer peer.mu.Unlock()

	if peer.PC.RemoteDescription() != nil {
		if peer.PC.RemoteDescription().Type == webrtc.SDPTypeAnswer &&
			peer.PC.SignalingState() == webrtc.SignalingStateStable {
			debugf("[API] Ignoring duplicate answer for peer: %s", id)
			return "duplicate answer", nil
		}
	}

	if state := peer.PC.SignalingState(); state != webrtc.SignalingStateHaveLocalOffer {
		debugf("[API] Ignoring answer in signaling state %s for peer: %s", state, id)
		return "signaling state " + state.String(), nil
	}

	return "", peer.PC.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeAnswer,
		SDP:  sdp,
	})
}

func (s *Stream) AddICECandidate(id string, candidate string, sdpMid string, sdpMLineIndex uint16) error {
	s.peersLock.RLock()
	peer, exists := s.peers[id]
	s.peersLock.RUnlock()
	if !exists {
		return fmt.Errorf("peer %s not found", id)
	}

	return peer.PC.AddICECandidate(webrtc.ICECandidateInit{
		Candidate:     candidate,
		SDPMid:        &sdpMid,
		SDPMLineIndex: &sdpMLineIndex,
	})
}

func (s *Stream) ClosePeer(id string) {
	s.peersLock.Lock()
	if peer, exists := s.peers[id]; exists {
		peer.deactivate()
		close(peer.stopSR)
		peer.PC.Close()
		delete(s.peers, id)
	}
	s.peersLock.Unlock()
}

// rtpPacketSize caps every RTP packet ffmpeg sends to the sidecar. Without a
// cap ffmpeg fills packets up to 1472 bytes; the sidecar forwards them as they
// are, and SRTP plus the UDP and IP headers push them past the usual 1500-byte
// MTU, so nearly every video packet (keyframes included) left as IP fragments.
// Routers and providers that drop fragmented UDP then let the small audio
// packets through but no video at all. 1200 is the size libwebrtc itself uses.
const rtpPacketSize = 1200

// rtpOutputArgs are the ffmpeg output options for one RTP stream to the sidecar.
func rtpOutputArgs(payloadType int, ssrc uint32, port int) []string {
	return []string{
		"-payload_type", strconv.Itoa(payloadType),
		"-ssrc", strconv.FormatUint(uint64(ssrc), 10),
		"-pkt_size", strconv.Itoa(rtpPacketSize),
		"-f", "rtp",
		fmt.Sprintf("rtp://127.0.0.1:%d", port),
	}
}

// volumePercent scales the source's audio on the way out, where 100 means
// leave it alone. A video is mastered at whatever loudness its creator chose,
// which is routinely far above a TeamSpeak channel's speaking level, so the
// caller usually wants this well below 100.
// audioSource, when set, is a second input whose audio is used instead of the
// source's own (a live page that serves picture and sound as separate streams).
// slateFont ships with fonts-dejavu-core (Dockerfile.sidecar).
const slateFont = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"

// cleanSlateText keeps what can sit inside drawtext's quoted text without escaping.
func cleanSlateText(text string) string {
	out := make([]rune, 0, len(text))
	for _, r := range text {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || strings.ContainsRune(" .!-", r) {
			out = append(out, r)
		}
	}
	if len(out) > 80 {
		out = out[:80]
	}
	return strings.TrimSpace(string(out))
}

func (s *Stream) StartFFmpeg(source string, audioSource string, width int, height int, framerate int, bitrate string, loop bool, volumePercent int, slateText string) {
	s.ffmpegLock.Lock()
	defer s.ffmpegLock.Unlock()
	if s.closed {
		return
	}

	s.stopSourceLocked()
	// Arm the rewriters. They don't recompute their offset on the next packet
	// through - the old ffmpeg's last packets can still be sitting in the
	// socket buffer - but on the next one that actually breaks the timeline.
	s.markNewRTPSegment()

	s.source = source

	w := width
	h := height
	fps := framerate

	if w <= 0 {
		w = envIntOrDefault("VIDEO_WIDTH", 1280)
	}

	if h <= 0 {
		h = envIntOrDefault("VIDEO_HEIGHT", 720)
	}

	if fps <= 0 {
		fps = envIntOrDefault("VIDEO_FRAMERATE", 30)
	}

	args := []string{}

	if source != "" {
		if strings.HasPrefix(source, "http://") || strings.HasPrefix(source, "https://") {
			args = append(args, "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5")
		} else if loop {
			args = append(args, "-stream_loop", "-1")
		}

		args = append(args, "-fflags", "+genpts+discardcorrupt", "-re", "-i", source)
		if audioSource != "" {
			args = append(args, "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
				"-fflags", "+genpts+discardcorrupt", "-re", "-i", audioSource)
		}
	} else {
		input := fmt.Sprintf("color=c=black:s=%dx%d:r=1", w, h)
		if text := cleanSlateText(slateText); text != "" {
			// A notice viewers can read (e.g. a Twitch ad break); 5 fps so a viewer joining gets a keyframe within 3 s
			input = fmt.Sprintf("color=c=0x18181b:s=%dx%d:r=5,drawtext=fontfile=%s:text='%s':fontcolor=white:fontsize=h/18:x=(w-text_w)/2:y=(h-text_h)/2", w, h, slateFont, text)
		}
		args = append(args, "-re", "-f", "lavfi", "-i", input)
	}

	vBitrate := strings.TrimSpace(bitrate)
	if vBitrate == "" {
		vBitrate = envOrDefault("VIDEO_BITRATE", "1500k")
	}
	audioDelayMs := envIntOrDefault("AUDIO_DELAY_MS", 0)

	if source != "" {
		vf := fmt.Sprintf(
			"fps=%d,scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,format=yuv420p",
			fps, w, h, w, h,
		)
		args = append(args,
			"-map", "0:v:0",
			"-vf", vf,
		)
	}
	args = append(args,
		"-pix_fmt", "yuv420p",
		"-c:v", "libvpx",
		// Lower = better quality per bit, more CPU per frame. 6 was the
		// fastest/lowest-quality setting, chosen back when encoding ran on
		// a single core; the second encoder thread leaves headroom to trade
		// some of that back for quality.
		"-cpu-used", envOrDefault("VIDEO_CPU_USED", "4"),
		"-deadline", "realtime",
		// Two threads, not one per CPU: libvpx's VP8 threads busy-wait for each
		// other, so more of them burn CPU instead of encoding faster. Measured with
		// 1080p60 on 12 CPUs: 12 threads took 10 CPUs and reached 42 fps, two
		// took 1.6 CPUs for the full 60 fps and a better picture (#651).
		"-threads", strconv.Itoa(envIntOrDefault("VIDEO_ENCODE_THREADS", min(runtime.NumCPU(), 2))),
		"-row-mt", "1",
		"-lag-in-frames", "0",
		"-error-resilient", "1",
		"-b:v", vBitrate,
		"-maxrate", vBitrate,
		"-bufsize", videoBufsize(vBitrate),
		"-keyint_min", "15",
		"-g", "15",
		"-auto-alt-ref", "0",
	)
	args = append(args, rtpOutputArgs(96, 11111111, s.videoPort)...)

	if source != "" {
		aBitrate := envOrDefault("AUDIO_BITRATE", "128k")

		audioMap := "0:a:0?"
		if audioSource != "" {
			audioMap = "1:a:0"
		}
		args = append(args,
			"-map", audioMap,
		)

		// One -af for the whole chain: a second one replaces the first rather
		// than adding to it, which would silently drop whichever came earlier.
		audioFilters := []string{}
		if volumePercent != 100 {
			v := volumePercent
			if v < 0 {
				v = 0
			}
			if v > 200 {
				v = 200
			}
			audioFilters = append(audioFilters, fmt.Sprintf("volume=%.2f", float64(v)/100))
		}
		if audioDelayMs > 0 {
			audioFilters = append(audioFilters, fmt.Sprintf("adelay=delays=%d:all=1", audioDelayMs))
		}
		if len(audioFilters) > 0 {
			args = append(args, "-af", strings.Join(audioFilters, ","))
		}

		args = append(args,
			"-c:a", "libopus",
			"-b:a", aBitrate,
			"-ar", "48000",
			"-ac", "2",
		)
		args = append(args, rtpOutputArgs(111, 22222222, s.audioPort)...)
	}

	log.Printf("[FFmpeg] %sStarting: source=%s video=:%d audio=:%d", s.logName(), logSafe(source), s.videoPort, s.audioPort)

	cmd := exec.Command(getFfmpegPath(), args...)
	cmd.Stdout = nil
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		log.Printf("[FFmpeg] %sStart error: %v", s.logName(), err)
		return
	}
	s.ffmpeg = cmd

	go func() {
		err := cmd.Wait()
		log.Printf("[FFmpeg] %sExited: %v", s.logName(), err)
		s.onFFmpegExit(cmd)
	}()
}

func (s *Stream) StopFFmpegLocked() {
	s.sourceEnded = false
	if s.ffmpeg != nil && s.ffmpeg.Process != nil {
		s.ffmpeg.Process.Kill()
		s.ffmpeg = nil
	}
}

// StopSource ends the picture but keeps the viewers, so another source can follow.
func (s *Stream) StopSource() {
	s.ffmpegLock.Lock()
	defer s.ffmpegLock.Unlock()
	s.stopSourceLocked()
}

func (s *Stream) stopSourceLocked() {
	s.StopFFmpegLocked()
	s.resetSyncTiming()
	s.drainRTPQueues()
	s.resetPeerStreamState()
}

// onFFmpegExit marks the source as ended only if cmd is still the current
// ffmpeg: one we killed or replaced has already been cleared from s.ffmpeg.
func (s *Stream) onFFmpegExit(cmd *exec.Cmd) {
	s.ffmpegLock.Lock()
	defer s.ffmpegLock.Unlock()
	if s.ffmpeg == cmd {
		s.ffmpeg = nil
		s.sourceEnded = true
	}
}

func (s *Stream) GetStats() map[string]interface{} {
	// ffmpegLock before peersLock, the order StartFFmpeg takes them in
	s.ffmpegLock.Lock()
	sourceEnded, source := s.sourceEnded, s.source
	s.ffmpegLock.Unlock()

	s.peersLock.RLock()
	defer s.peersLock.RUnlock()

	peers := map[string]interface{}{}
	for id, peer := range s.peers {
		// peersLock before peer.mu, as in the RTP forwarders; the report locks
		// are taken last and on their own.
		peer.mu.Lock()
		active := peer.Active
		peer.mu.Unlock()
		peers[id] = map[string]interface{}{
			"active": active,
			"state":  peer.PC.ICEConnectionState().String(),
			// Loss and jitter on the way to this viewer, from its RTCP receiver reports
			"video": peer.VideoRR.snapshot(),
			"audio": peer.AudioRR.snapshot(),
		}
	}

	return map[string]interface{}{
		"videoPort":    s.videoPort,
		"audioPort":    s.audioPort,
		"peerCount":    len(s.peers),
		"peers":        peers,
		"source":       source,
		"sourceEnded":  sourceEnded,
		"videoPackets": atomic.LoadUint64(&s.videoPktCount),
	}
}

// Stop ends the stream for good: encoder, sockets and every viewer.
func (s *Stream) Stop() {
	s.running.Store(false)
	s.ffmpegLock.Lock()
	defer s.ffmpegLock.Unlock()
	s.StopFFmpegLocked()

	if s.videoConn != nil {
		s.videoConn.Close()
	}
	if s.audioConn != nil {
		s.audioConn.Close()
	}

	s.peersLock.Lock()
	s.closed = true
	for id, peer := range s.peers {
		peer.deactivate()
		peer.PC.Close()
		delete(s.peers, id)
	}
	s.peersLock.Unlock()
}

// newAPI is the HTTP API the backend drives the sidecar with. Every call that concerns a stream
// names it in "stream"; without a name it means the default stream (backends that know only one).
func newAPI(sidecar *Sidecar) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("POST /peer/create", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Stream string `json:"stream"`
			ID     string `json:"id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		debugf("[API] Peer create requested: %s", req.ID)

		var sdp string
		stream, err := sidecar.find(req.Stream)
		if err == nil {
			sdp, err = stream.CreatePeer(req.ID)
		}
		if err != nil {
			log.Printf("[API] CreatePeer error: %s", logSafe(err.Error()))
			status := 500
			if errors.Is(err, errPortsFull) {
				status = 503
			}
			http.Error(w, err.Error(), status)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"sdp": sdp})
	})

	mux.HandleFunc("POST /peer/answer", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Stream string `json:"stream"`
			ID     string `json:"id"`
			SDP    string `json:"sdp"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		debugf("[API] Setting answer for peer: %s (%d bytes)", req.ID, len(req.SDP))

		var ignored string
		stream, err := sidecar.find(req.Stream)
		if err == nil {
			ignored, err = stream.SetAnswer(req.ID, req.SDP)
		}
		if err != nil {
			log.Printf("[API] SetAnswer error: %s", logSafe(err.Error()))
			http.Error(w, err.Error(), 500)
			return
		}
		resp := map[string]any{"status": "ok", "applied": ignored == ""}
		if ignored != "" {
			resp["reason"] = ignored
		}
		json.NewEncoder(w).Encode(resp)
	})

	mux.HandleFunc("POST /peer/ice", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Stream        string `json:"stream"`
			ID            string `json:"id"`
			Candidate     string `json:"candidate"`
			SDPMid        string `json:"sdpMid"`
			SDPMLineIndex uint16 `json:"sdpMLineIndex"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}

		stream, err := sidecar.find(req.Stream)
		if err == nil {
			err = stream.AddICECandidate(req.ID, req.Candidate, req.SDPMid, req.SDPMLineIndex)
		}
		if err != nil {
			log.Printf("[API] AddICE error: %s", logSafe(err.Error()))
			http.Error(w, err.Error(), 500)
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
	})

	mux.HandleFunc("POST /peer/close", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Stream string `json:"stream"`
			ID     string `json:"id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		if stream, err := sidecar.find(req.Stream); err == nil {
			stream.ClosePeer(req.ID)
		}
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
	})

	// POST /debug - the backend's debug switches that concern the sidecar (2.5.0+).
	mux.HandleFunc("POST /debug", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			AudioNack bool `json:"audioNack"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		audioNackDebug.Store(req.AudioNack)
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
	})

	mux.HandleFunc("POST /source", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Stream    string `json:"stream"`
			Source    string `json:"source"`
			Width     int    `json:"width"`
			Height    int    `json:"height"`
			Framerate int    `json:"framerate"`
			Bitrate   string `json:"bitrate"`
			// Loop defaults to true (matches prior behavior for local files,
			// e.g. an admin-provided background video) when omitted; the
			// backend sets it false for on-demand downloaded clips, which
			// should play once, not repeat.
			Loop *bool `json:"loop"`
			// Percent, omitted means 100 (the source's own level) so anything
			// driving this API directly keeps the behaviour it had before.
			Volume *int `json:"volume"`
			// Optional separate audio input (picture and sound as two streams)
			AudioSource string `json:"audioSource"`
			// Without a source: a notice shown on a plain background instead of black
			Text string `json:"text"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		loop := req.Loop == nil || *req.Loop
		volume := 100
		if req.Volume != nil {
			volume = *req.Volume
		}
		stream, err := sidecar.find(req.Stream)
		if err != nil {
			log.Printf("[API] Setting the source failed: %s", logSafe(err.Error()))
			http.Error(w, err.Error(), 500)
			return
		}
		log.Print(logSafe(fmt.Sprintf("[API] %sSetting source: %s (%dx%d @ %dfps, %s, loop=%v, volume=%d%%, separate audio=%v)", stream.logName(), req.Source, req.Width, req.Height, req.Framerate, req.Bitrate, loop, volume, req.AudioSource != "")))
		stream.StartFFmpeg(req.Source, req.AudioSource, req.Width, req.Height, req.Framerate, req.Bitrate, loop, volume, req.Text)
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
	})

	// POST /source/stop - no picture for now, the viewers stay; also the pause during an ad break.
	mux.HandleFunc("POST /source/stop", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Stream string `json:"stream"`
		}
		// Backends that know only one stream send no body here
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil && err != io.EOF {
			http.Error(w, err.Error(), 400)
			return
		}
		if stream, err := sidecar.find(req.Stream); err == nil {
			stream.StopSource()
		}
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
	})

	// POST /stream/open - every named stream starts with this and ends with /stream/close (4.1.0+).
	mux.HandleFunc("POST /stream/open", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Stream string `json:"stream"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		if _, err := sidecar.open(req.Stream); err != nil {
			log.Printf("[API] Opening a stream failed: %v", err)
			http.Error(w, err.Error(), 500)
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
	})

	// POST /stream/close - ends one stream with all its viewers, or every stream (4.1.0+). The backend
	// ends all of them when it starts: whatever still runs then belongs to one that is gone.
	mux.HandleFunc("POST /stream/close", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Stream string `json:"stream"`
			All    bool   `json:"all"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		if req.All {
			sidecar.closeAll()
		} else {
			sidecar.close(req.Stream)
		}
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
	})

	// GET /stats?stream=7 - one stream; without a name the default stream plus every named one under "streams".
	mux.HandleFunc("GET /stats", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(sidecar.stats(r.URL.Query().Get("stream")))
	})

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		health := map[string]interface{}{
			"status": "ok",
			// Another value than before means the sidecar was restarted and its streams are gone (4.1.0+)
			"startedAt": sidecar.startedAt,
		}
		if stream, err := sidecar.find(""); err == nil { // read by old backends
			health["videoPort"], health["audioPort"] = stream.videoPort, stream.audioPort
		}
		json.NewEncoder(w).Encode(health)
	})

	// GET /version - polled by the backend's update-check (see
	// packages/backend/src/utils/update-check.ts) to compare the sidecar's
	// actually-running version against main, independent of whether backend
	// or frontend were rebuilt at the same time. multiStream (4.1.0+) tells it
	// that calls may name a stream; without it there is only the default one.
	mux.HandleFunc("GET /version", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]interface{}{"version": Version, "multiStream": true})
	})

	// POST /restart - graceful self-restart, used by the backend's scheduled
	// container restart feature (see clusterzx/ts6-manager#55). Reuses the
	// same SIGINT/SIGTERM path below (sidecar.closeAll() + exit) rather than
	// duplicating shutdown logic; relies on the container's `restart:
	// unless-stopped` policy to bring it back up.
	mux.HandleFunc("POST /restart", func(w http.ResponseWriter, r *http.Request) {
		log.Println("[API] Restart requested")
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
		go func() {
			time.Sleep(200 * time.Millisecond) // let the response flush first
			syscall.Kill(os.Getpid(), syscall.SIGTERM)
		}()
	})

	return mux
}

func main() {
	port := 9800
	if p := os.Getenv("SIDECAR_PORT"); p != "" {
		if v, err := strconv.Atoi(p); err == nil {
			port = v
		}
	}

	sidecar := NewSidecar()
	// The default stream is there from the start, so a machine without free sockets fails right away
	if _, err := sidecar.open(""); err != nil {
		log.Fatalf("Failed to start RTP: %v", err)
	}

	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
		<-sigCh
		log.Println("Shutting down...")
		sidecar.closeAll()
		os.Exit(0)
	}()

	log.Printf("[Sidecar] HTTP API listening on :%d", port)
	if err := http.ListenAndServe(fmt.Sprintf(":%d", port), newAPI(sidecar)); err != nil {
		log.Fatalf("HTTP server error: %v", err)
	}
}
