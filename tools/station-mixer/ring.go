package main

import "sync"

// ring is a bounded byte FIFO shared by one FIFO reader goroutine and the mixer loop. Writes block
// when the buffer is full, which passes backpressure through the kernel FIFO to the ALSA file
// plugin and keeps the source close to real time instead of letting it run ahead.
type ring struct {
	mu     sync.Mutex
	cond   *sync.Cond
	data   []byte
	r      int
	w      int
	size   int
	closed bool
}

func newRing(capacity int) *ring {
	if capacity < 1 {
		capacity = 1
	}
	rg := &ring{data: make([]byte, capacity)}
	rg.cond = sync.NewCond(&rg.mu)
	return rg
}

func (rg *ring) write(p []byte) {
	for len(p) > 0 {
		rg.mu.Lock()
		for rg.size == len(rg.data) && !rg.closed {
			rg.cond.Wait()
		}
		if rg.closed {
			rg.mu.Unlock()
			return
		}
		free := len(rg.data) - rg.size
		n := len(p)
		if n > free {
			n = free
		}
		first := len(rg.data) - rg.w
		if first > n {
			first = n
		}
		copy(rg.data[rg.w:rg.w+first], p[:first])
		if n > first {
			copy(rg.data[0:n-first], p[first:n])
		}
		rg.w = (rg.w + n) % len(rg.data)
		rg.size += n
		p = p[n:]
		rg.cond.Broadcast()
		rg.mu.Unlock()
	}
}

// read copies a whole chunk only when that many bytes are already buffered. The mixer works in
// fixed 10 ms chunks, and taking a half chunk would insert a short gap in the middle of a stream
// and break frame timing between sources.
func (rg *ring) read(dst []byte) int {
	rg.mu.Lock()
	defer rg.mu.Unlock()
	if len(dst) == 0 || rg.size < len(dst) {
		return 0
	}
	n := len(dst)
	first := len(rg.data) - rg.r
	if first > n {
		first = n
	}
	copy(dst[:first], rg.data[rg.r:rg.r+first])
	if n > first {
		copy(dst[first:], rg.data[0:n-first])
	}
	rg.r = (rg.r + n) % len(rg.data)
	rg.size -= n
	rg.cond.Broadcast()
	return n
}

func (rg *ring) buffered() int {
	rg.mu.Lock()
	defer rg.mu.Unlock()
	return rg.size
}

func (rg *ring) close() {
	rg.mu.Lock()
	rg.closed = true
	rg.cond.Broadcast()
	rg.mu.Unlock()
}
