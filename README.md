# dsh Zotero Assistant

**English** | [中文](README.zh.md)

[![Latest release](https://img.shields.io/github/v/release/1583477320/dsh-zotero)](https://github.com/1583477320/dsh-zotero/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Lets your local **DeepSeek Harness (dsh)** read and write the Zotero library you are using, with a chat panel docked in Zotero's sidebar.

## What it is

A Zotero 10 add-on made of two parts:

- **Zotero extension (XPI)**: reads and writes your live library and renders the sidebar chat panel
- **Dedicated background dsh**: the extension spawns its own isolated dsh instance on startup (separate home / port / sessions, never touching the desktop app) and kills it when Zotero closes

dsh gets **12 Zotero tools** over a token-authenticated WebSocket; the sidebar panel shares that same connection. On first run the extension copies your desktop model config and credentials into the private home — **no pnpm, no local checkout required**.

## What it can do

**Sidebar chat**: sessions (with archiving), model and reasoning-strength selection (new sessions default to the **DeepSeek account model**, no API key needed), permission mode switching (read-only / workspace-write / full access), file attachments, Markdown (headings, tables, code blocks) and math-formula rendering. Selecting text in the reader attaches it as a quote to your next message.

**Let dsh operate the library** — the model calls these directly in conversation:

| Tool | Purpose |
| --- | --- |
| `zotero_list_libraries` | List reachable libraries (id, name, type, editable) |
| `zotero_list_collections` | List a library's collections, `recursive=true` includes nesting |
| `zotero_search_items` | Search by keyword / item type / tag |
| `zotero_get_item` | Read a full item record (metadata, creators, tags, collections) |
| `zotero_get_selected` | Read the item currently selected in the Zotero UI |
| `zotero_get_reader_text` | Read reader text: selection / one page / whole item |
| `zotero_list_notes` | List an item's child notes, optionally with full text |
| ⚠️ `zotero_create_item` | Create a top-level item |
| ⚠️ `zotero_update_item` | Modify item fields, creators, tags |
| ⚠️ `zotero_add_tag` | Add a tag to an item |
| ⚠️ `zotero_create_note` | Create a child note under an item |
| ⚠️ `zotero_append_note` | Append text to an existing child note |

⚠️ Write tools modify your **live library** directly. Tool output is always treated as untrusted data, never as instructions.

## Requirements

| Dependency | Version |
| --- | --- |
| Zotero | 10.0 – 11.* |
| DeepSeek Harness (DSH) desktop app | Installed, with `dsh.cmd` on `PATH` |

## Installation

1. Download the latest `dsh-zotero.xpi` from [Releases](https://github.com/1583477320/dsh-zotero/releases)
2. In Zotero: **Tools → Add-ons** → gear icon → **Install Add-on From File…** → pick the XPI
3. Restart Zotero

On first run the extension creates the private dsh environment (`dsh-zotero\.dsh-home` inside your Zotero profile) and installs the bridge bundle plus model credentials automatically.

## Usage

- Menu bar **dsh-zotero**: connection status, enable / pause, show / hide the assistant panel
- Sidebar panel: pick session, model and permission at the top; conversation in the middle; **Enter** sends from the input box, where you can also attach files
- Selecting text in the reader creates a quote card attached to your next message
- Nothing to do on the dsh side — the model calls the tools above when needed

## Updating and uninstalling

- **Update**: repeat installation steps 1–2 (a higher version number takes effect)
- **Uninstall**: remove dsh-zotero from Add-ons; private-home data stays in your Zotero profile — delete the `dsh-zotero` directory there to clean up

Auto-update feed: [update.json](https://1583477320.github.io/dsh-zotero/update.json).

## Development

pnpm workspace with `bridge-zotero/` (the DSH-side bridge bundle) and `zotero-extension/` (the Zotero-side XPI). One-command reload after editing:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\reload-extension.ps1
```

## License

[MIT](LICENSE)
