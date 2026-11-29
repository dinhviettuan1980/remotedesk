//go:build !windows

package main

import (
	"errors"
	"io"
	"os"
)

// System mode (SYSTEM service + desktop switching) is Windows-only.
const systemMode = false

func setSystemMode(bool)          {}
func onInputDesktop(f func())     { f() }
func captureDesktop() string      { return "" }
func desktopSwitched(string) bool { return false }
func userHome() (string, error)   { return os.UserHomeDir() }
func userTempDir() string         { return os.TempDir() }
func runService()                 {}

func spawnOnDesktop(string, []string, string, io.Writer) (capProc, io.ReadCloser, error) {
	return nil, nil, errors.New("not supported")
}
