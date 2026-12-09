package main

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func (a *App) SavePreviewProjectFile(path, content string) error {
	return writePreviewProject(path, strings.NewReader(content), replacePreviewProject)
}

func writePreviewProject(path string, content io.Reader, replace func(string, string) error) (err error) {
	info, err := os.Stat(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if info != nil {
		if !info.Mode().IsRegular() {
			return &os.PathError{Op: "save project", Path: path, Err: os.ErrInvalid}
		}
		if info.Mode().Perm()&0222 == 0 {
			return &os.PathError{Op: "save project", Path: path, Err: os.ErrPermission}
		}
	}
	temp, err := os.CreateTemp(filepath.Dir(path), ".w2proj-*.tmp")
	if err != nil {
		return err
	}
	name := temp.Name()
	// Close before replacing or removing the temporary file on Windows.
	defer func() {
		if temp != nil {
			err = errors.Join(err, temp.Close())
		}
		if err != nil {
			err = errors.Join(err, os.Remove(name))
		}
	}()
	if info != nil {
		if err := temp.Chmod(info.Mode().Perm()); err != nil {
			return err
		}
	}
	if _, err := io.Copy(temp, content); err != nil {
		return err
	}
	if err := temp.Sync(); err != nil {
		return err
	}
	err = temp.Close()
	temp = nil
	if err != nil {
		return err
	}
	return replace(name, path)
}
