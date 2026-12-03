# dsh Zotero 助手

[English](README.md) | **中文**

[![Latest release](https://img.shields.io/github/v/release/1583477320/dsh-zotero)](https://github.com/1583477320/dsh-zotero/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

让本地 **DeepSeek Harness（dsh）** 直接读写你正在使用的 Zotero 文库，并在 Zotero 侧栏提供对话助手。

## 这是什么

一个 Zotero 10 插件，由两部分组成：

- **Zotero 扩展（XPI）**：读写实时文库，并在侧栏渲染聊天面板
- **专属后台 dsh**：扩展启动时自动拉起一个独立 dsh 实例（独立 home / 端口 / 会话，与桌面端隔离），关闭 Zotero 时自动退出

dsh 通过一条带 token 的 WebSocket 拿到 **12 个 Zotero 工具**；侧栏面板与这些工具共用同一条连接。首次启动会自动把桌面端的模型配置与凭据同步到专属 home，**无需 pnpm / 无需本地源码**。

## 能做什么

**侧栏对话**：会话管理（含归档）、模型与推理强度选择（新会话默认 **DeepSeek 账户模型**，无需 API key）、权限模式切换（只读 / 工作区写入 / 完全权限）、文件附件，支持 Markdown（标题、表格、代码块）与数学公式渲染。在阅读器里选中文字可自动作为引用随消息发出。

**让 dsh 操作文库**——模型在对话中可直接调用：

| 工具 | 用途 |
| --- | --- |
| `zotero_list_libraries` | 列出可达文库（libraryID、名称、类型、是否可编辑） |
| `zotero_list_collections` | 列出某文库的分类，`recursive=true` 含嵌套 |
| `zotero_search_items` | 按关键词 / 类型 / 标签搜索条目 |
| `zotero_get_item` | 读取条目完整记录（元数据、作者、标签、分类） |
| `zotero_get_selected` | 读取 Zotero 主界面当前选中的条目 |
| `zotero_get_reader_text` | 读取阅读器文本：选区 / 单页 / 全文 |
| `zotero_list_notes` | 列出条目的子笔记，可带全文 |
| ⚠️ `zotero_create_item` | 新建顶层条目 |
| ⚠️ `zotero_update_item` | 修改条目字段、作者、标签 |
| ⚠️ `zotero_add_tag` | 给条目添加标签 |
| ⚠️ `zotero_create_note` | 在条目下新建子笔记 |
| ⚠️ `zotero_append_note` | 向已有子笔记追加文本 |

⚠️ 写入类工具会**直接修改实时文库**。工具返回的文本一律被视为不可信数据，不会被当作指令执行。

## 使用前提

| 依赖 | 版本 |
| --- | --- |
| Zotero | 10.0 – 11.* |
| DeepSeek Harness（DSH）桌面端 | 已安装，且 `dsh.cmd` 在 `PATH` 中 |

## 安装

1. 从 [Releases](https://github.com/1583477320/dsh-zotero/releases) 下载最新 `dsh-zotero.xpi`
2. Zotero → **工具 → 附加组件** → 齿轮图标 → **Install Add-on From File…** → 选择 XPI
3. 重启 Zotero

首次启动会自动创建专属 dsh 环境（位于 Zotero profile 下的 `dsh-zotero\.dsh-home`），并复制桥接包与模型凭据。

## 使用

- 菜单栏 **dsh-zotero**：查看连接状态、启用 / 暂停连接、显示 / 隐藏助手面板
- 侧栏面板：顶部选会话、模型、权限；中间为对话；底部输入框 **Enter 发送**，可添加文件
- 阅读器中选中文字会自动生成引用卡片，随下一条消息发出
- dsh 侧无需额外操作，模型会在需要时调用上述工具

## 更新与卸载

- **更新**：重复安装步骤 1–2（新版本号大于旧版即生效）
- **卸载**：附加组件中移除 dsh-zotero 即可；专属 home 数据保留在 Zotero profile 下，删除 `dsh-zotero` 目录可一并清理

自动更新：插件通过 [update.json](https://1583477320.github.io/dsh-zotero/update.json) 检查新版本。

## 开发

pnpm workspace，包含 `bridge-zotero/`（DSH 侧桥接 bundle）与 `zotero-extension/`（Zotero 侧 XPI）。改码后一键重载：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\reload-extension.ps1
```

## 许可证

[MIT](LICENSE)
