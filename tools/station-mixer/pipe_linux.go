//go:build linux

package main

import (
	"os"
	"syscall"
)

const fSetPipeSz = 1031

// shrinkPipe asks the kernel for the smallest pipe buffer (one page) when the kernel allows it.
// Failure is harmless: an unshrunk pipe still works, just with more latency.
func shrinkPipe(f *os.File) {
	raw, err := f.SyscallConn()
	if err != nil {
		return
	}
	_ = raw.Control(func(fd uintptr) {
		_, _, _ = syscall.Syscall(syscall.SYS_FCNTL, fd, fSetPipeSz, 4096)
	})
}
