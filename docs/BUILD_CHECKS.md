# 构建回归

使用 Go 1.23、Node.js/npm，以及 `go.mod` 对应版本的 Wails CLI：

```sh
go install github.com/wailsapp/wails/v2/cmd/wails@v2.10.1
cd frontend
npm ci
npm run check:bindings
npm run build
cd ..
go test -tags bindings ./...
```

`check:bindings` 调用真实的 `wails generate module`，先隔离已有 `frontend/wailsjs`，为首次生成临时补齐 `go:embed` 输入，再直接调用本地 `tsc` 检查全部新生成的原始 TS 声明与模型。专用 `tsconfig.bindings.json` 显式包含生成目录、启用严格检查且关闭 `skipLibCheck`。不运行补丁或 npm 生命周期钩子。成功时保留新绑定；失败时恢复原目录。临时目录与占位文件会清理。

`TestLocalAssetHTTP` 启动本地 HTTP 测试服务，调用生产代码中的资产 handler，使用前端 `toFileUrl` 相同的 `/abs_files/<absolute path>` 入口。覆盖模型/动作 JSON、moc/moc3、真实 PNG/JPG（含空格和中文目录）的 GET/HEAD，核对状态、正文、Content-Type/Length、Last-Modified 与 Accept-Ranges；还覆盖不存在文件、缺少路径、非法转义、错误路由、POST、Range 和缓存条件请求。moc 的 MIME 类型沿用系统 MIME 数据库。

`bindings` tag 允许在没有桌面库的机器上执行 Go 测试；这里的 HTTP 测试不代表 Wails 桌面启动。Windows 交叉构建也不能替代原生 Windows 构建及 WebView2 启动验收；运行或报告时需分别注明。

在 Linux 上交叉构建 Windows 应先完成上面的宿主绑定检查，再运行：

```sh
wails build -platform windows/amd64 -skipbindings -m -nosyncgomod
```

Wails 2.10.1 直接跨平台生成绑定时，会尝试在 Linux 执行 Windows 绑定程序并报 `exec format error`；这里的 `-skipbindings` 仅跳过已在宿主上干净生成及检查的步骤，仍执行前端检查、构建和 Windows 编译打包。
