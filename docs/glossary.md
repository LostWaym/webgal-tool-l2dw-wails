# 项目术语与入口

本文用于快速定位概念、模块入口和职责归属；具体行为以当前代码为准。

## 维护规范

- 收录项目特有或容易混淆的概念、别名、入口和归属；不为每个功能按钮或资源实例单独建条目。
- 每条以「术语 / 别名：简短定义 + 关键入口 + 必要归属」为主；相关概念就近合并。
- 不复述字段、算法、调用流程、布局或开发历史；已有条目足以定位时不扩写。
- 新增概念或入口、职责变化、功能移除时按需更新；普通功能改动不强制新增条目。
- 通用约束归 `AGENTS.md`，工具链坑点归 `docs/development_pitfalls.md`；不重复抄录。
- 先按关键词定位，再读取相关代码；若不能帮助找到正确入口，就不应收录。

## 基础与工具

- **主题 / 外观 / 编辑器换肤**：所有编辑器共享的本机偏好。外观入口在预览设置，色板在 `frontend/src/themes/palettes.json`；规范和同步入口见 `docs/THEMES.md`。

- **文件浏览器 / 文件对话框**：原生文件选择入口在 `app.go`，搜索 `runPicker`、`FileDialog`。
- **Live2D / 部件 / 动作 / 表情**：`frontend/src/live2d/coreAdapter.ts` 统一 Cubism 2 与 Cubism 4 的数据访问；代码关键词为 part、motion、expr、expression。
- **wmdl**：模型配置与数据结构分别在 `frontend/src/utils/wmdlUtils.ts`、`frontend/src/stores/wmdlTypes.ts`。
- **RTS**：通常指 rotation（旋转）、translate（位置）、scale（缩放）。
- **事件分发**：`frontend/src/stores/emitter.ts` 是 mitt 封装和 `StageEvents` 入口。
- **运行时共享**：`frontend/src/utils/runtimeRegistry.ts` 保存跨组件的 Pixi、容器、模型及清理引用。
- **DPI / 高分屏 / 画布视口**：`frontend/src/live2d/viewport.ts` 统一画布尺寸监听、DPR 同步与逻辑坐标下的视口位置保持，供各编辑器画布共用。
- **指令解析**：`frontend/src/utils/inst_utils.ts` 是 webgal-parser 的项目封装入口。

## 预览编辑器

- **主 App / 预览编辑器**：`frontend/src/App.vue` 为入口，`frontend/src/components/ModelPreviewApp/Stage.vue` 为舞台；状态由 `frontend/src/stores/previewStore.ts` 管理。
- **立绘列表**：`frontend/src/components/ModelPreviewApp/ModelList.vue`，包含模型、图片立绘、立绘组和特殊场景项。
- **操作区 / 页签 / 页签内容**：`frontend/src/components/ModelPreviewApp/ModelActionPanel.vue`；页签位于操作区上方，选中后显示对应内容。
- **专注模式 / 动作表情快速预览**：入口在 `frontend/src/App.vue`，界面在 `frontend/src/components/ModelPreviewApp/FocusMode.vue`；动作表情列表数据和目录规则共用 `frontend/src/utils/motionExpressionList.ts`。
- **预览设置 / 帧率限制 / 动作表情文件夹**：设置界面在 `frontend/src/components/ModelPreviewApp/Modal/PreviewSettingsModal.vue`，帧率与文件夹设置分别由 `frontend/src/composables/usePreviewFrameRateLimit.ts`、`frontend/src/composables/useMotionExpressionFolders.ts` 共享并通过 `app.go` 持久化。
- **预览视口初始设置**：`frontend/src/composables/usePreviewViewportSettings.ts` 按 Cubism 版本共享并通过 `app.go` 持久化，供 `frontend/src/components/common/Live2dPreview.vue` 使用。
- **GRS**：预览舞台对立绘等对象的快捷键变换操作，入口为 `frontend/src/components/ModelPreviewApp/Stage.vue`；`r` 模式连续旋转累加与视觉弧线计算在 `frontend/src/utils/previewRotation.ts`。
- **操作轮盘 / Ctrl + 右键**：预览舞台的上下文快捷操作；交互入口在 `frontend/src/components/ModelPreviewApp/Stage.vue`，显示组件为同目录的 `StageRadialMenu.vue`，选项与极坐标工具在 `frontend/src/utils/stageRadialMenu.ts`。
- **舞台游标 / 吸附参考线**：预览舞台的绝对坐标参考线；舞台操作在 `frontend/src/components/ModelPreviewApp/Stage.vue`，几何计算在 `frontend/src/utils/previewGuides.ts`。坐标归预览项目，也可在同模块的 `Modal/PreviewGuideManagerModal.vue` 单独管理和导入导出。常驻显示由 `frontend/src/composables/usePreviewGuideVisibility.ts` 共享并通过 `app.go` 持久化。
- **镜头 / 取景框**：预览编辑器的特殊物体；舞台显示与操作在 `frontend/src/components/ModelPreviewApp/Stage.vue`，主场景指令换算在 `frontend/src/composables/useShortcuts.ts`。
- **立绘组 / 立绘组快捷键复制**：数据归预览 store 管理；复制分发入口为 `frontend/src/composables/useShortcuts.ts` 的 `runShortcutForFigureGroup`。
- **背景 / 历史背景**：背景入口在立绘列表；历史界面与状态控制分别为 `frontend/src/components/ModelPreviewApp/Modal/BackgroundHistoryModal.vue`、`frontend/src/composables/useBackgroundHistoryModal.ts`，历史数据归预览 store。
- **变换快照**：数据归预览 store；界面和状态控制分别在 `frontend/src/components/ModelPreviewApp/Modal/TransformSnapshotModal.vue`、`frontend/src/composables/useTransformSnapshotModal.ts`。
- **预览项目 / w2proj**：项目界面在 `frontend/src/components/ModelPreviewApp/Modal/PreviewProjectModal.vue`，序列化与加载入口在 `frontend/src/utils/previewProject.ts`；索引见 `docs/W2PROJ.md`。
- **可折叠块 / 拖动滚动参考**：预览操作区的动作、表情块支持折叠、视口滚动与鼠标竖向拖动。

## 其他编辑器

- **改模编辑器 / 模型编辑器**：`frontend/src/components/ModelEditApp/ModelEditApp.vue` 为入口；舞台和操作区在同目录的 `EditStage.vue`、`EditActionPanel.vue`；状态在 `frontend/src/stores/wmdlModelEditor.ts`。
- **改模保存 / 未保存修改 / 舞台试播**：wmdl 与模型 JSON 分别保存，变更快照归 `wmdlModelEditor.ts`；动作、表情共用 `ModelEditApp/EditEntryList.vue`，预览分发使用 `StageEvents.ModelEditorPreview`，运行时播放入口为 `frontend/src/utils/modelEditorPreview.ts`。
- **表情编辑器 / 演出编辑器**：`frontend/src/components/ActorEditorApp/ActorEditApp.vue` 为入口；舞台与面板是同目录的 `ActorStage.vue`、`EditPanel.vue`；与改模编辑器共用 store 定义，但按 Pinia app 实例隔离；导出状态在 `frontend/src/composables/useActorEditorState.ts`。
- **动作采样表情**：表情编辑器从 MTN 或 motion3 选择单帧并替换当前表情参数；入口在 `frontend/src/components/ActorEditorApp/EditPanel.vue`，独立预览和时间轴在同目录的 `MotionSampleModal.vue`。
- **GIF 导出工作集**：`gifRender.ts` 负责预算与确认制抓帧；`gifCapture.ts` 复用读回资源；`gifFrameStore.ts` / `gifEncode.worker.ts` 负责私有暂存、固定读取槽与编码。预算口径与重现步骤见 `docs/GIF_EXPORT_CHECKS.md`。
- **动作编辑器**：入口为 `frontend/src/components/MotionEditorApp/MotionEditApp.vue`；开发前优先查阅 `docs/MOTION_DOC.md`，格式参考见 `docs/MOTION_FORMAT.md`。

## 通用组件

- **弹消息 / 气泡 / 提示**：`frontend/src/composables/useMessage.ts` 导出 `useMessage()`，提供 success、info、warning、error。
- **搜索栏**：`frontend/src/components/common/SearchInput.vue`；搜索规则见 `AGENTS.md`。
- **轻量数值输入**：共用控件为 `frontend/src/components/common/NumberInput.vue`，草稿与校验入口为 `frontend/src/composables/useNumberInput.ts`；交互规则见 `AGENTS.md`。
- **主题下拉框**：`frontend/src/components/common/ThemeSelect.vue`，提供带键盘操作和视口内弹层的单选控件。
- **开关 / toggle**：`frontend/src/style.css` 的 `ui-switch` 样式用于布尔功能开关；列表多选仍使用复选框。
- **拖拽调参输入**：`frontend/src/components/ModelEditApp/EditRangeCard.vue`，用于带重置和标签拖拽的数值调节。
- **通用模态模式**：`frontend/src/composables/useXxxModal.ts` 管理状态，Modal 组件通过 Teleport 挂载；可参考背景历史或滤镜预设。
