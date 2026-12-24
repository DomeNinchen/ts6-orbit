package main

import (
	"errors"
	"fmt"
	"net"
	"sync"
	"time"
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

// open returns the stream with this name and creates it first if there is none: a viewer may
// join before the first source is set, and after a sidecar restart the backend just goes on.
func (s *Sidecar) open(id string) (*Stream, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if stream, exists := s.streams[id]; exists {
		return stream, nil
	}
	stream := NewStream(id)
	if err := stream.StartRTP(); err != nil {
		stream.Stop()
		return nil, err
	}
	s.streams[id] = stream
	return stream, nil
}

func (s *Sidecar) find(id string) (*Stream, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if stream, exists := s.streams[id]; exists {
		return stream, nil
	}
	return nil, fmt.Errorf("stream %q not found", id)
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

// checkFreePorts fails when a viewer would not get its full set of UDP ports: one for the
// machine's own address and one per STUN server. pion only logs that and hands out an offer
// with few or no addresses, which leaves the viewer at "Connecting..." without any reason.
func checkFreePorts(portMin, portMax, need int) error {
	need = min(need, portMax-portMin+1)
	free := 0
	for port := portMin; port <= portMax && free < need; port++ {
		if conn, err := net.ListenUDP("udp4", &net.UDPAddr{Port: port}); err == nil {
			conn.Close()
			free++
		}
	}
	if free < need {
		return fmt.Errorf("%w: a viewer needs %d and only %d of %d-%d are free (ICE_UDP_PORT_MIN, ICE_UDP_PORT_MAX)", errPortsFull, need, free, portMin, portMax)
	}
	return nil
}
