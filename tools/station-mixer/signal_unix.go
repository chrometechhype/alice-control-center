//go:build !windows

package main

import (
	"os/signal"
	"syscall"
)

func ignoreSIGHUP() {
	signal.Ignore(syscall.SIGHUP)
}
