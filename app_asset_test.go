package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLocalAssetHTTP(t *testing.T) {
	dir := t.TempDir()
	modified := time.Date(2024, 1, 2, 3, 4, 5, 0, time.UTC)
	fixtures := []struct {
		name, contentType string
		body              []byte
	}{
		{"model.json", "application/json", []byte(`{"model":"model.moc","textures":["texture.png"]}`)},
		{"motion.motion3.json", "application/json", []byte(`{"Version":3,"Meta":{"Duration":1}}`)},
		{"目录 100%20/50%off.json", "application/json", []byte(`{"percent":"100%20/50%off"}`)},
		{"model.moc", "", []byte{0, 1, 2, 3, 255}},
		{"model.moc3", "", []byte{0, 3, 2, 1, 255}},
	}
	for _, image := range []struct{ source, name, contentType string }{
		{"frontend/src/assets/icons/eye.png", "texture.png", "image/png"},
		{"frontend/src/assets/backgrounds/default.jpg", "目录 空格/background.jpg", "image/jpeg"},
	} {
		body, err := os.ReadFile(image.source)
		if err != nil {
			t.Fatal(err)
		}
		fixtures = append(fixtures, struct {
			name, contentType string
			body              []byte
		}{image.name, image.contentType, body})
	}
	app := &App{}
	server := httptest.NewServer(http.HandlerFunc(app.serveFile))
	defer server.Close()
	request := func(t *testing.T, method, path string, headers http.Header) (*http.Response, []byte) {
		t.Helper()
		req, err := http.NewRequest(method, server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header = headers
		res, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		return res, body
	}
	for _, f := range fixtures {
		if f.contentType == "" {
			f.contentType = mime.TypeByExtension(filepath.Ext(f.name))
			if f.contentType == "" {
				f.contentType = http.DetectContentType(f.body)
			}
		}
		path := filepath.Join(dir, filepath.FromSlash(f.name))
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, f.body, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, modified, modified); err != nil {
			t.Fatal(err)
		}
		// Same /abs_files/<absolute path> URL as frontend/src/path_utils.ts, with literal '%' escaped once for HTTP.
		url := "/abs_files/" + strings.ReplaceAll(filepath.ToSlash(path), "%", "%25")
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			t.Run(f.name+"/"+method, func(t *testing.T) {
				res, body := request(t, method, url, nil)
				if res.StatusCode != http.StatusOK {
					t.Fatalf("status = %d, body = %q", res.StatusCode, body)
				}
				want := f.body
				if method == http.MethodHead {
					want = nil
				}
				if !bytes.Equal(body, want) {
					t.Fatalf("body differs: got %d bytes, want %d", len(body), len(want))
				}
				for key, want := range map[string]string{
					"Content-Type":   f.contentType,
					"Content-Length": fmt.Sprint(len(f.body)),
					"Last-Modified":  modified.Format(http.TimeFormat),
					"Accept-Ranges":  "bytes",
					"Content-Range":  "",
				} {
					if got := res.Header.Get(key); got != want {
						t.Errorf("%s = %q, want %q", key, got, want)
					}
				}
				t.Logf("status=%d body=%x type=%q length=%s modified=%q ranges=%q", res.StatusCode, sha256.Sum256(body), res.Header.Get("Content-Type"), res.Header.Get("Content-Length"), res.Header.Get("Last-Modified"), res.Header.Get("Accept-Ranges"))
			})
		}
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		for _, tc := range []struct {
			name, path, message string
			status              int
		}{
			{"missing-file", "/abs_files/" + filepath.ToSlash(filepath.Join(dir, "missing.png")), "404 page not found\n", http.StatusNotFound},
			{"missing-percent-file", "/abs_files/" + filepath.ToSlash(filepath.Join(dir, "missing%25file.png")), "404 page not found\n", http.StatusNotFound},
			{"missing-path", "/abs_files/", "missing path\n", http.StatusBadRequest},
			{"wrong-route", "/other", "404 page not found\n", http.StatusNotFound},
		} {
			t.Run(tc.name+"/"+method, func(t *testing.T) {
				res, body := request(t, method, tc.path, nil)
				want := tc.message
				if method == http.MethodHead {
					want = ""
				}
				if res.StatusCode != tc.status || string(body) != want {
					t.Fatalf("status=%d body=%q; want %d %q", res.StatusCode, body, tc.status, want)
				}
				if res.Header.Get("Content-Type") != "text/plain; charset=utf-8" || res.Header.Get("X-Content-Type-Options") != "nosniff" {
					t.Fatalf("unexpected error headers: %v", res.Header)
				}
				t.Logf("status=%d body=%x type=%q length=%s nosniff=%q", res.StatusCode, sha256.Sum256(body), res.Header.Get("Content-Type"), res.Header.Get("Content-Length"), res.Header.Get("X-Content-Type-Options"))
			})
		}
	}
	t.Run("method-not-allowed", func(t *testing.T) {
		res, body := request(t, http.MethodPost, "/abs_files/ignored", nil)
		if res.StatusCode != http.StatusMethodNotAllowed || string(body) != "method not allowed\n" {
			t.Fatalf("status=%d body=%q", res.StatusCode, body)
		}
	})
	url := "/abs_files/" + filepath.ToSlash(filepath.Join(dir, "model.json"))
	t.Run("range", func(t *testing.T) {
		res, body := request(t, http.MethodGet, url, http.Header{"Range": {"bytes=0-4"}})
		if res.StatusCode != http.StatusPartialContent || string(body) != string(fixtures[0].body[:5]) || res.Header.Get("Content-Range") != fmt.Sprintf("bytes 0-4/%d", len(fixtures[0].body)) {
			t.Fatalf("status=%d body=%q headers=%v", res.StatusCode, body, res.Header)
		}
	})
	t.Run("not-modified", func(t *testing.T) {
		res, body := request(t, http.MethodGet, url, http.Header{"If-Modified-Since": {modified.Format(http.TimeFormat)}})
		if res.StatusCode != http.StatusNotModified || len(body) != 0 || strings.TrimSpace(res.Header.Get("Last-Modified")) == "" {
			t.Fatalf("status=%d body=%q headers=%v", res.StatusCode, body, res.Header)
		}
	})
}
