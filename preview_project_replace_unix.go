//go:build !windows

package main

import "os"

func replaceFile(temp, target string) error {
	return os.Rename(temp, target)
}
