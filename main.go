package main

import (
	"embed"
	"net/http"
	"os"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

//go:embed all:frontend/dist
var assets embed.FS

// editorFlag 标记当前进程是否以"模型编辑器"模式启动。
// 主进程启动时不会带此 flag；子进程（由 App.OpenEditor 拉起）会带。
var editorFlag bool

// editorWmdlPath 由 --wmdl 参数携带；编辑器进程启动时若非空，会自动加载该 wmdl 文件。
var editorWmdlPath string

// actorFlag 标记当前进程是否以"表情编辑器"模式启动。
// 主进程启动时不会带此 flag；子进程（由 App.OpenActorEditor 拉起）会带。
var actorFlag bool

// actorWmdlPath 由 --actor-wmdl 参数携带；表情编辑器进程启动时若非空，会自动加载该 wmdl 文件。
var actorWmdlPath string

// motionFlag 标记当前进程是否以"动作编辑器"模式启动。
// 主进程启动时不会带此 flag；子进程（由 App.OpenMotionEditor 拉起）会带。
var motionFlag bool

// motionWmdlPath 由 --motion-wmdl 参数携带；动作编辑器进程启动时若非空，会自动加载该 wmdl 文件。
var motionWmdlPath string

// hasFlag 手动扫描 os.Args，避免引入 flag 包带来的额外输出副作用。
func hasFlag(args []string, name string) bool {
	for _, a := range args {
		if a == name {
			return true
		}
	}
	return false
}

// hasValue 返回 name 紧跟的下一个参数值；name 不存在或没有值时返回空串。
func hasValue(args []string, name string) string {
	for i, a := range args {
		if a == name && i+1 < len(args) {
			return args[i+1]
		}
	}
	return ""
}

func main() {
	editorFlag = hasFlag(os.Args[1:], "--editor")
	editorWmdlPath = hasValue(os.Args[1:], "--wmdl")
	actorFlag = hasFlag(os.Args[1:], "--actor")
	actorWmdlPath = hasValue(os.Args[1:], "--actor-wmdl")
	motionFlag = hasFlag(os.Args[1:], "--motion")
	motionWmdlPath = hasValue(os.Args[1:], "--motion-wmdl")

	app := NewApp()

	// Middleware that routes /abs_files/<abs-path> requests to our local
	// file handler, then falls back to the embedded frontend bundle.
	localMW := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if len(r.URL.Path) >= len("/abs_files/") && r.URL.Path[:len("/abs_files/")] == "/abs_files/" {
				app.serveFile(w, r)
				return
			}
			next.ServeHTTP(w, r)
		})
	}

	// 根据启动模式选择窗口标题、尺寸与窗口选项
	title := "L2DW-Wails - 预览编辑器"
	width, height := 1280, 800
	startTheme := &palettes[0]
	if id, err := app.GetAppTheme(); err == nil {
		startTheme = findPalette(id)
	}
	bg, theme := startTheme.nativeWindow()
	winOpts := &windows.Options{Theme: theme}
	switch app.AppMode() {
	case "editor":
		title = "L2DW-Wails - 模型编辑器"
		width, height = 1400, 900
	case "actor":
		title = "L2DW-Wails - 表情编辑器"
		width, height = 1200, 800
	case "motion":
		title = "L2DW-Wails - 动作编辑器"
		width, height = 1600, 900
	}

	err := wails.Run(&options.App{
		Title:            title,
		Width:            width,
		Height:           height,
		MinWidth:         900,
		MinHeight:        600,
		BackgroundColour: bg,
		AssetServer: &assetserver.Options{
			Assets:     assets,
			Handler:    http.HandlerFunc(app.serveFile),
			Middleware: assetserver.ChainMiddleware(localMW),
		},
		OnStartup:     app.startup,
		OnBeforeClose: app.beforeClose,
		Windows:       winOpts,
		Bind: []interface{}{
			app,
		},
	})

	if err != nil {
		println("Error:", err.Error())
	}
}
