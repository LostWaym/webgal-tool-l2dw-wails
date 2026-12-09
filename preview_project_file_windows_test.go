package main

import (
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestPreviewProjectLockedWindowsTarget(t *testing.T) {
	app := &App{}
	path := filepath.Join(t.TempDir(), "locked.w2proj")
	const original = `{"stage":{"x":0.123456789}}`
	if err := app.SavePreviewProjectFile(path, original); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	if err := app.SavePreviewProjectFile(path, "{}"); err == nil {
		t.Fatal("replacement succeeded despite deny-delete sharing")
	}
	assertProjectFile(t, path, original)
}
