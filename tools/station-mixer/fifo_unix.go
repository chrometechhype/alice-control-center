//go:build unix

package main

import (
	"os"
	"syscall"
)

// prepareFIFO keeps an existing named pipe instead of unlinking it. A client can already be blocked in
// open(2) on that inode when the mixer restarts; replacing it would leave that client waiting forever
// on a pipe nobody will read. Only a non-FIFO leftover at the path is replaced.
func prepareFIFO(path string) error {
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeNamedPipe != 0 {
			return os.Chmod(path, 0o666)
		}
		if err := os.Remove(path); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := syscall.Mkfifo(path, 0o666); err != nil {
		return err
	}
	return os.Chmod(path, 0o666)
}
