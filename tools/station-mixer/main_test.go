package main

import (
	"encoding/binary"
	"testing"
	"time"
)

func sample(v int16) []byte {
	b := make([]byte, 2)
	binary.LittleEndian.PutUint16(b, uint16(v))
	return b
}

func frame(l, r int16) []byte {
	return append(sample(l), sample(r)...)
}

func at(t *testing.T, b []byte, sampleIndex int) int16 {
	t.Helper()
	return int16(binary.LittleEndian.Uint16(b[sampleIndex*2 : sampleIndex*2+2]))
}

func TestMixChunkAddsSources(t *testing.T) {
	dst := append(frame(1000, -1000), frame(2000, -2000)...)
	mixChunk(dst, append(frame(234, 500), frame(-100, 1)...))
	if got := at(t, dst, 0); got != 1234 {
		t.Fatalf("left[0] = %d, want 1234", got)
	}
	if got := at(t, dst, 1); got != -500 {
		t.Fatalf("right[0] = %d, want -500", got)
	}
	if got := at(t, dst, 2); got != 1900 {
		t.Fatalf("left[1] = %d, want 1900", got)
	}
	if got := at(t, dst, 3); got != -1999 {
		t.Fatalf("right[1] = %d, want -1999", got)
	}
}

func TestMixChunkSaturatesInsteadOfWrapping(t *testing.T) {
	dst := append(frame(30000, -30000), frame(32767, -32768)...)
	mixChunk(dst, append(frame(20000, -20000), frame(10, -10)...))
	want := []int16{32767, -32768, 32767, -32768}
	for i, w := range want {
		if got := at(t, dst, i); got != w {
			t.Fatalf("sample %d = %d, want %d", i, got, w)
		}
	}
}

func TestRingReturnsOnlyWholeChunks(t *testing.T) {
	rg := newRing(64)
	rg.write([]byte{1, 2, 3, 4, 5, 6})
	buf := make([]byte, 4)
	if n := rg.read(buf); n != 4 {
		t.Fatalf("first read = %d, want 4", n)
	}
	if got := rg.buffered(); got != 2 {
		t.Fatalf("buffered = %d, want 2", got)
	}
	if n := rg.read(buf); n != 0 {
		t.Fatalf("partial chunk must wait, read = %d", n)
	}
	rg.write([]byte{7, 8})
	if n := rg.read(buf); n != 4 {
		t.Fatalf("second read = %d, want 4", n)
	}
	for i, w := range []byte{5, 6, 7, 8} {
		if buf[i] != w {
			t.Fatalf("byte %d = %d, want %d", i, buf[i], w)
		}
	}
}

func TestRingWrapsAroundAndPreservesOrder(t *testing.T) {
	rg := newRing(8)
	rg.write([]byte{1, 2, 3, 4, 5})
	out := make([]byte, 3)
	if rg.read(out) != 3 || out[0] != 1 || out[2] != 3 {
		t.Fatalf("first read = %v", out)
	}
	rg.write([]byte{6, 7, 8, 9})
	if rg.buffered() != 6 {
		t.Fatalf("buffered = %d, want 6", rg.buffered())
	}
	out = make([]byte, 6)
	rg.read(out)
	for i, w := range []byte{4, 5, 6, 7, 8, 9} {
		if out[i] != w {
			t.Fatalf("wrapped byte %d = %d, want %d", i, out[i], w)
		}
	}
}

func TestRingBackpressureUnblocksAfterRead(t *testing.T) {
	rg := newRing(8)
	rg.write([]byte{1, 2, 3, 4, 5, 6, 7, 8})
	done := make(chan struct{})
	go func() {
		rg.write([]byte{9, 10})
		close(done)
	}()
	// Let the writer reach the full-buffer wait: without backpressure it would finish here.
	deadline := time.Now().Add(200 * time.Millisecond)
	for time.Now().Before(deadline) {
		select {
		case <-done:
			t.Fatal("write into a full ring returned without a read")
		default:
			time.Sleep(time.Millisecond)
		}
	}
	out := make([]byte, 4)
	if n := rg.read(out); n != 4 {
		t.Fatalf("read = %d, want 4", n)
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("writer stayed blocked after the reader freed space")
	}
	if rg.buffered() != 6 {
		t.Fatalf("buffered = %d, want 6", rg.buffered())
	}
}
