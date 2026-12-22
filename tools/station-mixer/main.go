package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	chunkMillis = 10
	// ringMillis is deliberately short: whatever sits in the ring is added latency before Alice's
	// reply reaches the headphones. 60 ms absorbs scheduling jitter between the FIFO readers and the
	// 10 ms output ticks without making speech feel delayed.
	ringMillis = 60
	frameBytes = 4 // stereo S16_LE
)

var sourceNames = []string{"voice", "music", "clip"}

type mixer struct {
	dir      string
	outPCM   string
	aplay    string
	rate     int
	channels int
	chunk    int
	rings    []*ring

	mu       sync.Mutex
	proc     *exec.Cmd
	stdin    io.WriteCloser
	restarts int

	stopping atomic.Bool
	stopCh   chan struct{}
	stopOnce sync.Once
}

func (m *mixer) stop() {
	m.stopOnce.Do(func() {
		m.stopping.Store(true)
		close(m.stopCh)
		m.mu.Lock()
		if m.stdin != nil {
			_ = m.stdin.Close()
		}
		if m.proc != nil && m.proc.Process != nil {
			_ = m.proc.Process.Kill()
		}
		m.mu.Unlock()
	})
}

// writeStatus replaces the status file atomically. The route script and panel read it without
// locking, so a half-written file could otherwise look like a dead mixer.
func (m *mixer) writeStatus(state string) {
	path := filepath.Join(m.dir, "status")
	tmp := path + ".tmp"
	body := fmt.Sprintf(
		"out=%s\npid=%d\nrestarts=%d\nupdated=%d\n",
		state, os.Getpid(), m.restarts, time.Now().Unix(),
	)
	if err := os.WriteFile(tmp, []byte(body), 0o644); err != nil {
		return
	}
	_ = os.Rename(tmp, path)
}

func (m *mixer) clearProc() {
	m.mu.Lock()
	if m.stdin != nil {
		_ = m.stdin.Close()
	}
	m.proc = nil
	m.stdin = nil
	m.mu.Unlock()
}

func (m *mixer) runOutput() {
	args := []string{
		"-q", "-D", m.outPCM,
		"-t", "raw",
		"-f", "S16_LE",
		"-r", strconv.Itoa(m.rate),
		"-c", strconv.Itoa(m.channels),
	}
	cmd := exec.Command(m.aplay, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		m.writeStatus("retry")
		time.Sleep(time.Second)
		return
	}
	cmd.Stdout = io.Discard
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "aplay start failed: %v\n", err)
		m.writeStatus("retry")
		time.Sleep(time.Second)
		return
	}
	m.mu.Lock()
	m.proc = cmd
	m.stdin = stdin
	m.mu.Unlock()

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	// aplay exits immediately when BlueALSA cannot open the PCM (headphones vanished, transport
	// still busy, ALSA config rejected). Only after a short survival window is «ok» honest.
	select {
	case <-done:
		m.clearProc()
		m.restarts++
		m.writeStatus("retry")
		time.Sleep(time.Second)
		return
	case <-m.stopCh:
		m.clearProc()
		_ = cmd.Process.Kill()
		<-done
		return
	case <-time.After(350 * time.Millisecond):
	}
	if m.stopping.Load() {
		m.clearProc()
		_ = cmd.Process.Kill()
		<-done
		return
	}
	m.writeStatus("ok")
	lastStatus := time.Now()

	chunk := m.chunk
	mix := make([]byte, chunk)
	src := make([]byte, chunk)
	for !m.stopping.Load() {
		for i := range mix {
			mix[i] = 0
		}
		for _, rg := range m.rings {
			if rg.read(src) == chunk {
				mixChunk(mix, src)
			}
		}
		if _, err := stdin.Write(mix); err != nil {
			break
		}
		if time.Since(lastStatus) >= time.Second {
			m.writeStatus("ok")
			lastStatus = time.Now()
		}
		// A child that exited while the pipe still had room would otherwise only be noticed when
		// the pipe filled; checking the waiter makes recovery immediate.
		select {
		case <-done:
			m.clearProc()
			m.restarts++
			m.writeStatus("retry")
			time.Sleep(time.Second)
			return
		default:
		}
	}
	// Either a write failed or shutdown was requested. Closing stdin lets a healthy aplay drain
	// and a dying one finish; killing covers the case where it is stuck in the audio driver.
	m.mu.Lock()
	if m.stdin != nil {
		_ = m.stdin.Close()
	}
	if m.proc != nil && m.proc.Process != nil {
		_ = m.proc.Process.Kill()
	}
	m.mu.Unlock()
	<-done
	m.clearProc()
	if m.stopping.Load() {
		return
	}
	m.restarts++
	m.writeStatus("retry")
	time.Sleep(time.Second)
}

func (m *mixer) run() {
	for !m.stopping.Load() {
		m.runOutput()
	}
}

func pumpFIFO(path string, rg *ring, chunk int, stop <-chan struct{}) {
	buf := make([]byte, 16384)
	padding := make([]byte, chunk)
	for {
		select {
		case <-stop:
			return
		default:
		}
		// Opening read-only blocks until a writer (the ALSA file plugin) opens its end. The file
		// stays open for the lifetime of one playback client; EOF means that client closed it.
		f, err := os.OpenFile(path, os.O_RDONLY, 0)
		if err != nil {
			time.Sleep(100 * time.Millisecond)
			continue
		}
		// A kernel FIFO defaults to 64 KiB (341 ms of 48 kHz stereo PCM). Shrinking it to one page
		// keeps pipelined buffering low while still giving the pump a useful read window.
		shrinkPipe(f)
		residue := 0
		for {
			n, err := f.Read(buf)
			if n > 0 {
				rg.write(buf[:n])
				residue = (residue + n) % chunk
			}
			if err != nil {
				if !errors.Is(err, io.EOF) {
					fmt.Fprintf(os.Stderr, "fifo read %s: %v\n", path, err)
				}
				break
			}
		}
		_ = f.Close()
		// A clip rarely ends on a 10 ms boundary. Padding the last chunk with silence lets the mixer
		// consume it whole instead of leaving a few bytes in the ring to stick to the next playback.
		if residue != 0 {
			rg.write(padding[:chunk-residue])
		}
	}
}

func main() {
	dir := flag.String("dir", "/tmp/acc-mix", "working directory for FIFOs and status")
	outPCM := flag.String("out", "acc_bt_out", "ALSA PCM that owns the BlueALSA output")
	aplayPath := flag.String("aplay", "aplay", "aplay executable")
	rate := flag.Int("rate", 48000, "output sample rate")
	channels := flag.Int("channels", 2, "output channels")
	flag.Parse()

	ignoreSIGHUP()
	if err := os.MkdirAll(*dir, 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "mkdir %s: %v\n", *dir, err)
		os.Exit(1)
	}
	m := &mixer{
		dir:      *dir,
		outPCM:   *outPCM,
		aplay:    *aplayPath,
		rate:     *rate,
		channels: *channels,
		chunk:    (*rate / 1000) * chunkMillis * *channels * 2,
		stopCh:   make(chan struct{}),
	}
	if m.chunk <= 0 || *rate <= 0 || *channels <= 0 {
		fmt.Fprintln(os.Stderr, "invalid rate or channels")
		os.Exit(2)
	}
	if resolved, err := exec.LookPath(*aplayPath); err == nil {
		m.aplay = resolved
	}
	ringBytes := *rate * frameBytes * ringMillis / 1000
	if ringBytes < m.chunk*2 {
		ringBytes = m.chunk * 2
	}
	for _, name := range sourceNames {
		path := filepath.Join(*dir, name+".fifo")
		if err := prepareFIFO(path); err != nil {
			fmt.Fprintf(os.Stderr, "mkfifo %s: %v\n", path, err)
			os.Exit(1)
		}
		rg := newRing(ringBytes)
		m.rings = append(m.rings, rg)
		go pumpFIFO(path, rg, m.chunk, m.stopCh)
	}
	m.writeStatus("starting")

	signals := make(chan os.Signal, 2)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-signals
		m.stop()
	}()
	// A blocked driver call that refuses to return must not leave an orphaned mixer behind after
	// the route has been turned off.
	go func() {
		<-m.stopCh
		time.Sleep(2 * time.Second)
		os.Exit(0)
	}()

	fmt.Fprintf(os.Stderr, "acc-mixer started pid=%d dir=%s out=%s\n", os.Getpid(), *dir, *outPCM)
	m.run()
	m.writeStatus("stopped")
	for _, rg := range m.rings {
		rg.close()
	}
}
