//go:build !linux

package main

import "os"

func shrinkPipe(f *os.File) {}
