# PromptX for Windows

The 0.5.10 installer includes PromptX Desktop 0.5.10 and the 0.5.5 local gateway.

PromptX rewrites each manually submitted message **before the task model receives it**. Codex and Claude Code send requests through a local replacement gateway. pi replaces its input in the extension input event.

## Windows install

[Download the latest Windows x64 release](https://github.com/chenxicore/PromptX/releases/latest) and run the installer. Select **安装后开启自动优化** to use the existing client models immediately, then click **安装并打开设置**. New installations start with optimization off unless you select the switch. Reopen any running AI clients to load their new settings. To open the settings window later, search for **PromptX 设置** in the Windows Start menu.

From v0.5.10, click **检查更新** in the settings sidebar. After confirmation the app downloads and verifies the latest Windows installer, updates the existing installation and reopens Settings. The upgrade keeps the existing configuration and history. Older installers that you downloaded are ordinary files and can be removed from the download folder when you no longer need them.

The installer includes both executables and needs no Node.js runtime on the target computer. Run `node build-setup.mjs` after `npm run build:exe` to build it from source on Windows.

### Optional PowerShell install from the ZIP archive

Keep this structure:

```text
install-exe.ps1
dist/promptx-win-x64.exe
dist/PromptX-Settings.exe
```

Run PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\install-exe.ps1
```

The installer copies both executables to `%LOCALAPPDATA%\PromptX`, installs the pi extension, and starts the local gateway. Automatic optimization is off on first install. Enable it in Settings and reopen Codex or Claude Code to load the replacement endpoint.

When using the PowerShell installer to update the gateway executable, turn off optimization, reopen the AI clients to load their original endpoints, and use `promptx gateway-stop` before updating.

## Control panel

Run `PromptX-Settings.exe` or `promptx ui` to open the native Windows settings window. It lets you:

- Open **优化记录** to compare and copy the original prompt and rewrite. The page updates automatically while open. The local history contains the ten most recent successful automatic rewrites across clients, newest first. Failures, manual previews and delivery events are skipped. A rewrite does not guarantee upstream delivery. The rolling file `audit.recent-10.json` sits beside the full audit log in plain text. It is rebuilt from that log at startup and updated after each successful rewrite. Older audit entries remain available in the full log.
- Turn automatic prompt replacement on or off. Turning it off restores the original Codex/Claude endpoints; pi passes input through. Turning it on routes supported clients through PromptX again.
- Run `promptx gateway-stop` to stop PromptX and restore the original Codex/Claude endpoints, so those clients connect directly while PromptX is stopped. Run `promptx gateway-start` to start PromptX and enable replacement again.
- Reuse each current client request's model and authentication, or configure a separate rewrite model with an OpenAI Responses, OpenAI Chat Completions, or Anthropic Messages endpoint.
- Test a separately configured rewrite model with a fixed sample prompt before saving the settings.
- Remove the saved API key. Saving the removal switches PromptX to the client model.

Custom API keys are encrypted with Windows DPAPI for the current Windows account. The settings page is served only on loopback and uses a secret local URL. In client reuse mode, no separate key is stored.

## What happens to each message

1. The client sends its normal inference request to the local gateway.
2. PromptX extracts the latest user text and bounded recent user/assistant text.
3. PromptX calls the same upstream endpoint with the model and authorization headers from that request to rewrite the prompt.
4. PromptX validates the rewrite, substitutes it into the original request body, and forwards that body to the task model. Streaming output is passed back through.

If rewriting or validation fails, PromptX returns an error and blocks that task request. It does not fall back to sending the original text. Host control replies, tool results, and system messages pass through without a rewrite.

The rewrite call receives the original prompt and may be visible as a separate request in the company gateway's logs and scoring data. It uses the configured model and may incur an additional model charge and delay. PromptX does not hide that request. The task model receives the replaced prompt. Local audit records both versions so the change can be reviewed.

## Supported setups

| Client | Replacement method | Requirements |
| --- | --- | --- |
| Codex | Local HTTP proxy replaces `input` before forwarding | A configured OpenAI-compatible provider with an explicit `base_url`; signed AWS request bodies are not supported. WebSocket transport is disabled so requests cannot bypass replacement. |
| Claude Code | Local HTTP proxy replaces `messages` before forwarding | An explicit `ANTHROPIC_BASE_URL` in `settings.json` or the environment inherited by the installer. |
| pi | `input` extension returns transformed text | pi installed in the default or `PI_CODING_AGENT_DIR` extension directory. |

OAuth-only endpoints, signed AWS providers, and client modes that do not use these configured HTTP endpoints are not automatically intercepted. `promptx auto-status` shows which clients were configured. If a client is not supported, it remains on its original endpoint.

## Inspect, stop, restore

```powershell
promptx ui
promptx auto-status
promptx audit --tail 5
promptx gateway-stop
promptx gateway-start
promptx auto-uninstall
```

`auto-uninstall` restores endpoints that still point to PromptX, removes PromptX's old Codex/Claude hooks and pi extension, and stops the gateway. Settings are backed up as `.promptx-backup-*` before edits. If a client setting was changed manually after installation, uninstall leaves that setting alone.

On unexpected exit the monitor restores client endpoints independently and restarts the gateway in pass-through mode, even if optimization was already off. A temporarily unreadable client configuration is left untouched and retried every two seconds. The settings window reports pending clients when opened. Intentional shutdown waits for successful restoration. Reopen clients to load direct endpoints before intentionally stopping the service. Clients caching the local address can resume once the listener is back. In-flight requests can fail during the restart. If the monitor also stops or the port is unavailable, use `promptx gateway-stop` to restore endpoint settings for the next client launch.

pi only optimizes with an explicit enabled setting. Missing or unreadable settings leave input unchanged. For Claude tool results with additional user text, only the top-level text is rewritten. Tool continuations can reuse an existing validated rewrite across a model switch within the same request context. Checks for numeric values, common units and explicit instructions are mechanical and cannot prove that the meaning of a rewrite is identical.

Audit data is stored in `%LOCALAPPDATA%\promptx\audit.jsonl`; the gateway cache and configuration are in `%APPDATA%\promptx`. These files can include prompt text and the replacement. Authentication headers are not written to audit logs.

## Development

```powershell
npm install
npm test
npm run build:exe
```

`npm run build:exe` uses the local Windows x64 Node.js runtime to create `dist\promptx-win-x64.exe`.
