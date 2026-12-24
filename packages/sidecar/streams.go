package main

import (
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
)

var errStreamClosed = errors.New("the stream was ended")

// errPortsFull is answered with status 503, so the backend can tell it from other failures.
var errPortsFull = errors.New("no free UDP port left for another viewer")

// Sidecar holds the running streams by the name the backend gave them. They share
// nothing but the HTTP API and the UDP range for viewers: starting, changing or
// ending one leaves the others alone.
type Sidecar struct {
	mu        sync.Mutex
	streams   map[string]*Stream
	startedAt int64
}

func NewSidecar() *Sidecar {
	return &Sidecar{streams: make(map[string]*Stream), startedAt: time.Now().UnixMilli()}
}

// open starts a stream under this name; one that still runs under it is ended first.
func (s *Sidecar) open(id string) (*Stream, error) {
	s.close(id)
	s.mu.Lock()
	defer s.mu.Unlock()
	stream := NewStream(id)
	if err := stream.StartRTP(); err != nil {
		stream.Stop()
		return nil, err
	}
	s.streams[id] = stream
	return stream, nil
}

// find returns a running stream. A named one is there from /stream/open to /stream/close only, so a
// viewer who joins too late cannot bring it back; the default one is for backends that do neither.
func (s *Sidecar) find(id string) (*Stream, error) {
	s.mu.Lock()
	stream, exists := s.streams[id]
	s.mu.Unlock()
	if exists {
		return stream, nil
	}
	if id == "" {
		return s.open(id)
	}
	return nil, fmt.Errorf("stream %q is not open", id)
}

func (s *Sidecar) close(id string) {
	s.mu.Lock()
	stream, exists := s.streams[id]
	delete(s.streams, id)
	s.mu.Unlock()
	if exists {
		stream.Stop()
	}
}

func (s *Sidecar) closeAll() {
	s.mu.Lock()
	streams := s.streams
	s.streams = make(map[string]*Stream)
	s.mu.Unlock()
	for _, stream := range streams {
		stream.Stop()
	}
}

// stats describes one stream; one that does not exist (yet) has no viewers and no packets.
func (s *Sidecar) stats(id string) map[string]interface{} {
	stream, err := s.find(id)
	if err != nil {
		stream = &Stream{}
	}
	stats := stream.GetStats()
	if id != "" {
		return stats
	}

	s.mu.Lock()
	named := make(map[string]*Stream, len(s.streams))
	for name, stream := range s.streams {
		if name != "" {
			named[name] = stream
		}
	}
	s.mu.Unlock()
	all := make(map[string]interface{}, len(named))
	for name, stream := range named {
		all[name] = stream.GetStats()
	}
	stats["streams"] = all
	return stats
}

// logName starts a log line about this stream; empty for the default one.
func (s *Stream) logName() string {
	if s.id == "" {
		return ""
	}
	return "Stream " + logSafe(s.id) + ": "
}

// peerName is how a viewer appears in the log: the same viewer can watch several streams.
func (s *Stream) peerName(id string) string {
	if s.id == "" {
		return logSafe(id)
	}
	return logSafe(s.id + "/" + id)
}

// viewerNet opens the UDP ports of one viewer: one per address of this machine, per announced
// address and per STUN server. When the range has no free port left, pion only logs it; missing
// tells CreatePeer.
type viewerNet struct {
	*stdnet.Net
	portMin, portMax int
	missing          atomic.Bool
}

// ListenUDP opens the asked port or, if that is taken, another one of the range: what pion would do
// itself, except that here it shows when none is left.
func (n *viewerNet) ListenUDP(network string, addr *net.UDPAddr) (transport.UDPConn, error) {
	if addr == nil || addr.Port < n.portMin || addr.Port > n.portMax {
		return n.Net.ListenUDP(network, addr)
	}
	size := n.portMax - n.portMin + 1
	for i := range size {
		try := *addr
		try.Port = n.portMin + (addr.Port-n.portMin+i)%size
		if conn, err := n.Net.ListenUDP(network, &try); !errors.Is(err, syscall.EADDRINUSE) {
			return conn, err
		}
	}
	n.missing.Store(true)
	return nil, fmt.Errorf("no free port in %d-%d: %w", n.portMin, n.portMax, syscall.EADDRNOTAVAIL) // the one error pion does not retry
}

// reachableFromOutside tells whether an offer has an address that works beyond this machine. The one
// of a Docker network alone leaves the viewer at "Connecting..." without any reason.
func reachableFromOutside(sdp string) bool {
	if ips := announcedIPs(); len(ips) > 0 { // viewers in the same network can use only these
		return !slices.ContainsFunc(ips, func(ip string) bool { return !strings.Contains(sdp, " "+ip+" ") })
	}
	for _, line := range strings.Split(sdp, "\n") {
		// a=candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ...
		f := strings.Fields(line)
		if !strings.HasPrefix(line, "a=candidate:") || len(f) < 8 {
			continue
		}
		ip := net.ParseIP(f[4])
		if f[7] == "srflx" || (ip.IsGlobalUnicast() && !ip.IsPrivate()) {
			return true
		}
	}
	return false
}
