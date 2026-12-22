//go:build !unix

package main

import "errors"

// The mixer only runs on the Linux station. Unit tests on Windows exercise scheduling and mixing,
// not the FIFO layer, so this stub keeps `go test` buildable outside Unix.
func prepareFIFO(path string) error {
	return errors.New("FIFO creation is only available on the station")
}
