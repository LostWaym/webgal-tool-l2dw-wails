package main

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
)

func assertProjectFile(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil || string(got) != want {
		t.Fatalf("reopen %q: %q, %v; want %q", path, got, err, want)
	}
	files, err := os.ReadDir(filepath.Dir(path))
	if err != nil || len(files) != 1 || files[0].Name() != filepath.Base(path) {
		t.Fatalf("unexpected files after save: %v, %v", files, err)
	}
}

func TestSavePreviewProjectFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "项目.w2proj")
	app := &App{}
	for _, text := range []string{`{"x":1.123456789012345}`, `{"x":-2.987654321987654}`} {
		if err := app.SavePreviewProjectFile(path, text); err != nil {
			t.Fatal(err)
		}
		assertProjectFile(t, path, text)
	}
}

func TestPreviewProjectFailurePreservesOriginal(t *testing.T) {
	const old, next = `{"version":1}`, `{"x":0.123456789012345}`
	fault := errors.New("injected I/O failure")
	for _, step := range []string{"write", "replace"} {
		t.Run(step, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "document.w2proj")
			if err := os.WriteFile(path, []byte(old), 0640); err != nil {
				t.Fatal(err)
			}
			var source io.Reader = strings.NewReader(next)
			if step == "write" {
				source = io.MultiReader(strings.NewReader("partial"), iotest.ErrReader(fault))
			}
			err := writePreviewProject(path, source, func(temp, target string) error {
				if step == "write" || filepath.Dir(temp) != filepath.Dir(path) || temp == path || target != path {
					t.Fatalf("unexpected replacement %q -> %q", temp, target)
				}
				for file, want := range map[string]string{temp: next, target: old} {
					data, err := os.ReadFile(file)
					if err != nil || string(data) != want {
						t.Fatalf("before replacement %q = %q, %v", file, data, err)
					}
				}
				return fault
			})
			if !errors.Is(err, fault) {
				t.Fatalf("expected injected failure, got %v", err)
			}
			assertProjectFile(t, path, old)
		})
	}
}
