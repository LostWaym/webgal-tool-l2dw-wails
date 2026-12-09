# 预览项目（.w2proj）

预览编辑器的 JSON 项目文件，保存立绘、立绘组、背景与主场景、变换快照及模板等状态；字段以代码为准。资源只保存路径，不打包，外部文件变化可能影响加载结果。

## 保存内容

- **立绘列表**：顺序、类型、名称、可见性、模型或图片路径、变换、滤镜、动作、表情、眨眼、注视，以及忽略立绘组选中选项。Live2D 还保存指令模板、运行时 bounds 和子模型路径等信息。
- **立绘组**：名称、锚点、目标立绘与嵌套组，以及背景、全部立绘、主场景指令、镜头变换和仅编辑锚点等选项。
- **背景与主场景**：背景图片路径、各自的变换与滤镜，以及背景和主场景的指令模板。
- **镜头**：保存取景框的变换；旧项目没有镜头数据时使用默认取景框。
- **舞台游标**：保存参考线的轴和绿框坐标，不跟随主场景变换；旧项目没有游标数据时使用空列表。常驻显示开关属于应用设置，不写入项目。
- **变换快照**：全部快照的名称与变换数据。
- **图片立绘模板**：全局立绘模板和变换模板。

## 代码索引

- **界面与确认**：`frontend/src/components/ModelPreviewApp/Modal/PreviewProjectModal.vue`；药丸入口在 `ModelList.vue`，舞台重建在 `frontend/src/App.vue`。
- **格式、保存与加载**：`frontend/src/utils/previewProject.ts`，搜索 `PreviewProject`、`serializePreviewProject`、`choosePreviewProject`、`applyPreviewProject`、`validate`。
- **保存状态与文件替换**：`frontend/src/composables/usePreviewProjectDocument.ts` 管理路径、未保存状态与操作确认；`preview_project_file.go` 写入临时文件并调用对应平台的替换操作。
- **资源路径**：项目路径换算使用 `frontend/src/path_utils.ts`；文件对话框与缺失文件检查在 `app.go`，搜索 `PreviewProjectFile`、`MissingPreviewProjectFiles`。
- **舞台恢复**：`frontend/src/components/ModelPreviewApp/Stage.vue`，搜索 `init`、`loadOne`；项目状态归 `frontend/src/stores/previewStore.ts`。

## 操作边界

- 打开或另存为后，保存项目（Ctrl+S）写回当前路径；未命名项目会先选择保存位置。项目面板显示路径与未保存标记，另存为可更换路径。
- 加载前展示清单。切换项目或关闭预览窗口时，如有未保存修改，可保存、放弃或取消。项目写入同目录临时文件，完成后替换目标。
- 缺失资源会警告，用户可取消或继续；不保存选中项、搜索词等界面状态。
- 同一次选择和确认加载复用已读取的模型描述；重新选择项目会读取磁盘上的最新描述。
- 项目格式或加载行为变化时同步更新本索引，不在此重复维护字段清单或实现流程。
