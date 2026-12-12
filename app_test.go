package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestConfigAtomicSaveAndCorruptProtection(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "L2DW", "config.json")
	app := &App{configPath: cfgPath}

	// Missing config file should return empty config without error.
	cfg, err := app.loadConfig()
	if err != nil {
		t.Fatalf("loadConfig on missing file: unexpected error %v", err)
	}
	if cfg.NextArgMode != "" || cfg.LegacyExpressionBlendMode {
		t.Fatalf("loadConfig on missing file: got %+v", cfg)
	}

	// Initial write and atomic overwrite should leave only config.json (no temp leftovers).
	if err := app.SetNextArgMode("all"); err != nil {
		t.Fatalf("SetNextArgMode(all): %v", err)
	}
	if err := app.SetLegacyExpressionBlendMode(true); err != nil {
		t.Fatalf("SetLegacyExpressionBlendMode(true): %v", err)
	}
	if got := app.GetNextArgMode(); got != "all" {
		t.Fatalf("GetNextArgMode = %q, want %q", got, "all")
	}
	if !app.GetLegacyExpressionBlendMode() {
		t.Fatal("GetLegacyExpressionBlendMode = false, want true")
	}
	entries, err := os.ReadDir(filepath.Dir(cfgPath))
	if err != nil || len(entries) != 1 || entries[0].Name() != "config.json" {
		t.Fatalf("unexpected files in config dir after atomic save: %v, %v", entries, err)
	}

	// Corrupted config.json must return an error and must not be overwritten by Set* or cachePickerDir.
	const corrupt = `{"nextArgMode": "all", broken`
	if err := os.WriteFile(cfgPath, []byte(corrupt), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := app.loadConfig(); err == nil {
		t.Fatal("loadConfig on corrupt JSON: expected error, got nil")
	}
	if err := app.SetNextArgMode("none"); err == nil {
		t.Fatal("SetNextArgMode on corrupt JSON: expected error, got nil")
	}
	app.cachePickerDir(slotMotion, dir, pickerDir)

	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != corrupt {
		t.Fatalf("corrupt config.json was overwritten: got %q, want %q", raw, corrupt)
	}
}

func TestSaveDialogDefaultDirectoryValidation(t *testing.T) {
	existing := t.TempDir()
	missing := filepath.Join(existing, "does-not-exist")
	fileAsDir := filepath.Join(existing, "not-a-dir.txt")
	if err := os.WriteFile(fileAsDir, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}

	if got := existingDir(existing); got != existing {
		t.Fatalf("existingDir(%q) = %q", existing, got)
	}
	if got := existingDir(missing); got != "" {
		t.Fatalf("existingDir(missing) = %q, want empty", got)
	}
	if got := existingDir(fileAsDir); got != "" {
		t.Fatalf("existingDir(file) = %q, want empty", got)
	}

	wmdlExist := saveWmdlDialogOptions(filepath.Join(existing, "hero.json"))
	if wmdlExist.DefaultDirectory != existing || wmdlExist.DefaultFilename != "hero.wmdl" {
		t.Fatalf("saveWmdlDialogOptions(existing) = %+v", wmdlExist)
	}
	wmdlMissing := saveWmdlDialogOptions(filepath.Join(missing, "hero.json"))
	if wmdlMissing.DefaultDirectory != "" || wmdlMissing.DefaultFilename != "hero.wmdl" {
		t.Fatalf("saveWmdlDialogOptions(missing) = %+v", wmdlMissing)
	}

	lanimExist := saveLanimDialogOptions(filepath.Join(existing, "walk.lanim.json"))
	if lanimExist.DefaultDirectory != existing || lanimExist.DefaultFilename != "walk.lanim.json" {
		t.Fatalf("saveLanimDialogOptions(existing) = %+v", lanimExist)
	}
	lanimMissing := saveLanimDialogOptions(filepath.Join(missing, "walk.lanim.json"))
	if lanimMissing.DefaultDirectory != "" || lanimMissing.DefaultFilename != "walk.lanim.json" {
		t.Fatalf("saveLanimDialogOptions(missing) = %+v", lanimMissing)
	}

	modelExist := saveModelJsonDialogOptions(filepath.Join(existing, "model3.json"))
	if modelExist.DefaultDirectory != existing || modelExist.DefaultFilename != "model3.json" {
		t.Fatalf("saveModelJsonDialogOptions(existing) = %+v", modelExist)
	}
	modelMissing := saveModelJsonDialogOptions(filepath.Join(missing, "model3.json"))
	if modelMissing.DefaultDirectory != "" || modelMissing.DefaultFilename != "model3.json" {
		t.Fatalf("saveModelJsonDialogOptions(missing) = %+v", modelMissing)
	}
}

func TestPickerCacheDir(t *testing.T) {
	root := t.TempDir()
	subDir := filepath.Join(root, "motions")
	if err := os.MkdirAll(subDir, 0755); err != nil {
		t.Fatal(err)
	}
	filePath := filepath.Join(subDir, "idle.motion3.json")

	if got := pickerCacheDir(subDir, pickerDir); got != subDir {
		t.Fatalf("pickerCacheDir(pickerDir) = %q, want %q", got, subDir)
	}
	if got := pickerCacheDir(filePath, pickerFile); got != subDir {
		t.Fatalf("pickerCacheDir(pickerFile) = %q, want %q", got, subDir)
	}
	if got := pickerCacheDir(filePath, pickerFiles); got != subDir {
		t.Fatalf("pickerCacheDir(pickerFiles) = %q, want %q", got, subDir)
	}

	cfgPath := filepath.Join(root, "L2DW", "config.json")
	app := &App{configPath: cfgPath}
	app.cachePickerDir(slotMotion, subDir, pickerDir)
	app.cachePickerDir(slotModel, filePath, pickerFile)

	cfg, err := app.loadConfig()
	if err != nil {
		t.Fatalf("loadConfig: %v", err)
	}
	if cfg.LastDirs[slotMotion] != subDir {
		t.Fatalf("persisted motion dir = %q, want %q", cfg.LastDirs[slotMotion], subDir)
	}
	if cfg.LastDirs[slotModel] != subDir {
		t.Fatalf("persisted model dir = %q, want %q", cfg.LastDirs[slotModel], subDir)
	}
}

func TestResolveAppModePriority(t *testing.T) {
	cases := []struct {
		editor, actor, motion bool
		want                  string
	}{
		{false, false, false, "main"},
		{true, false, false, "editor"},
		{false, true, false, "actor"},
		{false, false, true, "motion"},
		{true, true, false, "editor"},
		{true, false, true, "editor"},
		{false, true, true, "actor"},
		{true, true, true, "editor"},
	}
	for _, tc := range cases {
		if got := resolveAppMode(tc.editor, tc.actor, tc.motion); got != tc.want {
			t.Errorf("resolveAppMode(%v, %v, %v) = %q, want %q", tc.editor, tc.actor, tc.motion, got, tc.want)
		}
	}
}
