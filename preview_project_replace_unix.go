//go:build !windows

package main

import "os"

func replacePreviewProject(temp, target string) error {
	return os.Rename(temp, target)
}
