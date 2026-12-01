# 侧栏控制件：模型选择 / 图片附件 / 权限（rc.1 契约已定）

日期：2026-12-01
状态：执行中
父计划：`2026-11-30-dsh-zotero-panel.md`（侧栏 P1–P10）

## 目标

dsh-browser 侧栏有三个控制件我们没有，用户明确要求补齐：
1. **模型选择**（composer 里的模型 chip ＋ 菜单，含推理力度）
2. **上传附件**（图片，draft chips → `session.prompt` 的 image content part）
3. **权限修改**（当前权限 chip ＋ 预设目录；rc.1 只能改"新会话默认值"）

## 已验证的 rc.1 契约（勿再考古）

运行时：`0.2.2-rc.1`，本机 `D:\dh\resources\app.asar\dsh\`。
asar 可用 Node 原始字节解析：`u32@12` = JSON 头长度，头在偏移 16，数据基址 = 16+jsonLen。

### 新增面板 RPC（`PANEL_RPC_METHODS` 白名单 ＋ host-api `invokeTarget`）

| 面板方法 | namespace | method | args（`assertExactArguments` 按名校验） | 结果 |
| --- | --- | --- | --- | --- |
| `session.modelCatalog` | session | modelCatalog | `{}`（零参） | `{default:{provider,model,reasoningEffort?}, routableProviders:string[], groups:[{id,name,models:[{id,name,description?,reasoning?:{efforts:[{id,name,description?}],defaultEffort?},badge?:{text}}]}]}` |
| `session.selectModel` | session | selectModel | `{request:{sessionId,provider,model,reasoningEffort?}}` | `{selected:{provider,model,reasoningEffort?}}` |
| `session.projections` | session | projections | `{request:{sessionId}}` | projections 映射；含 `modelSelection:{lastUsed,next}`、`permissions:{currentValue}` |
| `permissionPresets.catalog` | permissionPresets | catalog | `{}`（零参） | `{options:[{value,name,description?}],defaultOptions:[...],defaultPreset}` |
| `settings.describe` | settings | describe | `{}`（**零参**，一次返回全部命名空间；revision 从 `namespaces[]` 按 `ns==='permission'` 取） | `{writable,hasDocument,namespaces:[{ns,schema,value,applies:'live',secrets,revision,...}]}` |
| `settings.mutate` | settings | mutate | `{ns:'permission', ops:[{op:'set',path:['defaultPreset'],value}], expectedRevision:number}` | 新的 describe 视图 |

- 权限命名空间常量：`PERMISSION_SETTINGS_NS = "permission"`。
- **rc.1 没有"当前会话权限"的 setter**（官方 `dsh-client-ui-permission-presets` 只写 default）。UI 必须如实标注「新会话默认」，不得假装改了当前会话。
- 现有 8 个方法的映射见 `host-api.ts` `invokeTarget`（`session.list→args:{_request}`，其余 `→args:{request}`）。

### `session.prompt` content part（已确认 jsonSchema）

```jsonc
// 至少一个非空白 text part 或 attachment
[ {type:'text', text},
  {type:'image', mediaType:'image/png'|'image/jpeg'|'image/webp'|'image/gif', data:'<base64>', name?},
  {type:'file', receiptId} ]   // v1 不用 file
```
- 图片**内联**发送，无需 `fileUploads/upload`（那是非图片文件路径）。
- prompt request：`requestId, sessionId, mode:'queue'|'steer', content, clientTimeZone?`。

### 会话摘要 `permissions`

`{currentValue:string}`——预设键 / `'auto'` / `'custom'`，只读。
可选项来自 `permissionPresets.catalog`。

### 官方参考实现（rc.1）

- 模型：`dsh-client-ui-model-selection/lib/client.js`（`remote.session.modelCatalog()` → `sessions.selectModel({...})`）
- 权限：`dsh-client-ui-permission-presets/lib/client.js`（`remote.permissionPresets.catalog()`；写默认值走 `settings.mutate`）
- 附件：`dsh-client-ui-conversation/lib/client.js`（`fileUploads/upload` 仅非图片；图片内联）
- dsh-browser 前端参考：`D:\dsh插件\dsh-browser\extensions\dsh-browser\src\panel\{attachments,permissions}.tsx|ts`、`App.tsx` 的 `.composer-model`

## 任务

### R1 桥接协议与适配（TS，bridge-zotero）

1. `protocol.ts`：`PANEL_RPC_METHODS` 加 6 个方法；`isPanelRpcMethod` 与其 spec（数量 8→14、恰好性、未知值 false）同步。
2. `host-api.ts` `invokeTarget` 加映射；零参方法 `args:{}`；`session.projections/settings.*` 走 `args:{request}` 或 `{ns,ops,expectedRevision}`。
3. 测试：`invokeTarget` 每个新方法的 namespace/method/args；白名单之外仍 `not-found`。
4. 全绿后提交（`pnpm --filter dsh-zotero-bridge test` 若被 pnpm 自身 install 故障打断，用 `node --test` 直跑对照）。

### R2 图片附件（extension，panel-ui）

1. composer 区加 **回形针/图片按钮** → XUL `nsIFilePicker`（mode open, filter images）或 HTML `<input type=file>`；读字节 → base64；用 `win.Image` data URI onload 量宽高（鲸鱼同款机制已证可用）。
2. 本地校验（dsh-browser 同款错误语义）：仅 png/jpeg/webp/gif；单张 ≤ 8MB；每条消息 ≤ 4 张；总计 ≤ 24MB；量不出尺寸/解码失败 → 提示不崩溃。
3. draft 图片渲染为可 × 移除的缩略 chip（`data:` 图，geom 上限 ~64px）。
4. 发送：`content = [{type:'text',text}, ...draftImages.map({type:'image',mediaType,data,name})]`；无文字但有图也允许发送。
5. 用户气泡持久化：`messages` 行加 `images?:[{mediaType,data,name}]`；气泡内渲染缩略图；`session/history` 的 user 行若 `content` 带 image part 则解析回 `images`（data 在则恢复，缺则只留文字）。
6. 测试：picker 假件；超限各错误码；chip 移除；prompt content 顺序（text 在前）；quote ＋ image 共存；history 恢复/缺失 data 降级；dispose 清理。

### R3 模型选择（extension，panel-ui）

1. composer 行加 **模型 chip**（dsh-browser `.composer-model` 位置：输入盒内左下）。文案 `${modelName}${effort?' · '+effort:''}`；无目录/失败 → 「选择模型」。
2. 首次需要时 `rpc('session.modelCatalog',{})`，结果按 `groups[].models[]` 渲染菜单；模型行下可展开 `reasoning.efforts`（含 `defaultEffort`，空项=默认）。
3. 选中 → `rpc('session.selectModel',{sessionId,provider,model,reasoningEffort?})`；成功更新 chip；失败显示 `${code}: ${message}` 并回滚。
4. 当前值：`rpc('session.projections',{sessionId})` → `modelSelection.next ?? modelSelection.lastUsed`；无则用目录 `default`。会话切换时重取。
5. 测试：目录解析（groups/reasoning）；菜单渲染；selectModel 载荷与回滚；projections 缺字段降级；切换会话刷新。

### R4 权限控制件（extension，panel-ui）

1. composer 区加 **权限 chip**：`session.projections → permissions.currentValue`（缺 → 隐藏整个控件，符合官方"无权限服务则隐藏"）。
2. 菜单：`permissionPresets.catalog` 的 `options`；当前值高亮；`auto`/`custom` 仅展示不可选中。
3. 选中一个**配置的预设** → 两跳写"新会话默认"：
   - `settings.describe` 取 `revision`
   - `settings.mutate({ns:'permission',ops:[{op:'set',path:['defaultPreset'],value}],expectedRevision:revision})`
   - chip 副标签显示「默认」，状态行提示「已更新新会话默认权限；当前会话不变」。
   - 若 `settings.describe/mutate` 不可达 → 菜单只读 ＋ tooltip「当前运行时不支持会话内切换」。
4. **严禁**让 UI 暗示当前会话权限已改变。
5. 测试：projections 缺失隐藏；目录渲染；auto/custom 不可选；describe→mutate 顺序与载荷；失败降级只读。

### R5 文档、版本、安装、验收

1. `README.md`/`README.zh.md`：侧栏表补三行；排错表补「模型目录为空 / 图片超限 / 权限控件只改默认值」。
2. 版本 0.3.8 → 0.3.9（distribution 门要求严格大于已装 0.3.8——**若安装时已更高，顺延**）；`xpi.test.mjs` 期望版本同步。
3. 构建：12 个交付 JS `node --check`、`node --test test/*.test.mjs`（绕开 pnpm install 间歇故障）、`node scripts/build.mjs`。
4. 安装：关 Zotero → 删 `prefs.js` 中 `extensions.installedDistroAddon.dsh-zotero@dsh.local` 行 → 暂存 `D:\Zotero\distribution\extensions\` → 启动 → 验证 `extensions.json` 版本与 active、marker 恢复 → 删 distribution。
5. 父级 live 复核：`zotero_list_libraries`；请用户分别验证三个控件。
6. 提交（`git add` 后 `git commit -F -` 传 here-string，避免反引号破坏命令行）。

## 风险

- **PrintWindow 不可用**：本机 Gecko 抓图跨重启字节相同（缓存帧），一切视觉验收以用户肉眼 ＋ 文档内 `elementFromPoint` 为准。
- **权限只能改默认值**：若用户要"当前会话切换"，须明确告知 rc.1 限制（dsh-browser 的 rc.2 才有 `session.permissions` setter）。
- **history 图片恢复**：取决于 mux 是否持久化 image `data`；无 data 时优雅降级为纯文字。
- **跨隔间/沙箱**：文件读取优先 XUL `nsIFilePicker` 返回的 nsIFile ＋ `Zotero.File`/`FileUtils`；HTML file input 作为备选。

## 完成定义

- R1–R4 全部测试绿（桥接 ＋ 扩展），12 交付 JS 语法过，XPI 构建过。
- distribution 安装成功，`extensions.json` 记录正确，distribution 目录已删。
- 用户实测：模型菜单可选且生效；图片可附、超限有提示、发送带图；权限 chip 显示当前值且"默认值"修改有明确提示。
- git 干净，README 与实现一致。
