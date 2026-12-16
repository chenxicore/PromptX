# PromptX for Windows and macOS

The Windows installer and macOS disk image include PromptX Desktop and gateway 0.5.28.

PromptX rewrites confirmed user submissions **before the task model receives them**. Codex and Claude Code send requests through a local replacement gateway. Pi replaces interactive input in its extension.

## macOS install

Use the universal DMG from [GitHub Releases](https://github.com/chenxicore/PromptX/releases) on macOS 13 or newer, with Apple silicon or Intel. Open the disk image, drag **PromptX** to **Applications**, eject the image, then launch the installed app. The Node.js runtime is included. This build is ad hoc signed and has no Apple Developer ID or notarization. macOS may prevent the app from opening. Verify the download and follow your organization's software policy.

Choose **接入客户端** to install the integrations for your account, then enable **自动优化** and reopen your clients. Use **应用管理** to change login startup or detect clients added later. Settings, prompt logs and recent history are under `~/Library/Application Support/promptx`. The encryption key for a custom model is stored in the login keychain. Before removing the app, exit the AI clients and choose **应用管理 → 移除 PromptX 接入** to restore direct connections.

To build on macOS with Xcode command line tools and Node 22, run `npm ci` and `npm run build:dmg`. The build verifies the Node distributions, both architectures, code signatures and mounted disk image, and checks the copied application in an isolated home directory. The output is in `dist/`.

## Windows install

[Download the latest Windows x64 release](https://github.com/chenxicore/PromptX/releases/latest) and run the installer. On first installation, accept `%LOCALAPPDATA%\PromptX` or use **更改…** to choose a local folder. Select **安装后开启自动优化** to use the existing client models immediately, then click **安装并打开设置**. New installations start with optimization off unless you select the switch. Reopen any running AI clients to load their new settings. Open **PromptX** from the Start menu for daily use.

Desktop displays its version above **检查更新**. The Start menu and a matching installer both open Settings. Use **应用管理** to check the current and default program locations, open the installation folder, repair shortcuts or uninstall. For a full reinstall of the same binaries, start the installer with `--repair`. Only first-time installations offer a location chooser.

The Windows installer automatically restarts an older gateway when idle, preserving the master switch, client selections and model settings. If the window shows **等待空闲更新网关**, keep Settings open. It retries every eight seconds. Reopening Settings resumes retries. Older gateways through 0.5.26 require a quiet local port, so an idle connection may delay the switch. Let running tasks finish and avoid sending new messages during the brief restart. New requests during the switch can fail. Closing the optimization switch restores the saved client endpoints. A running AI client can still use its cached local endpoint until you fully exit and reopen it. Close those clients before uninstalling to avoid interrupting requests.

Setup verifies the new shortcut before retiring older PromptX shortcuts, notifies Windows Shell of changes and removes completed installer downloads from its own update cache. Windows Search may still list manually downloaded installers and previously opened files. PromptX leaves Downloads and system-wide search history alone.

To uninstall, close AI clients and click **应用管理 → 卸载 PromptX** or use **Windows Settings → Apps → Installed apps → PromptX**. Confirm the prompt to restore direct connections, remove the automatic integrations, stop the service and remove the startup entry, shortcuts and executables. If endpoint restoration fails, resolve the client configuration issue and retry. The uninstaller retains user configuration and history in `%APPDATA%\promptx` and `%LOCALAPPDATA%\promptx`. To change the installation location, uninstall and run setup again.

From v0.5.10, click **检查更新** in the settings sidebar. After confirmation the app downloads and verifies the latest Windows installer, updates the existing installation and reopens Settings. The upgrade keeps the existing configuration and history. Older installers that you downloaded are ordinary files and can be removed from the download folder when you no longer need them.

After a local build, run `powershell.exe -NoProfile -STA -File .\test\desktop-upgrade.ps1` to test both setup layouts and a live gateway replacement in a temporary directory.

The installer includes both executables and needs no Node.js runtime on the target computer. After `npm run build:exe` on Windows, use `node build-setup.mjs --local` to reuse the filename `PromptX-Setup.exe` for local testing. Run `.\test\desktop-cleanup.ps1` in PowerShell to test shortcut and cache cleanup in a temporary directory. Run `node build-setup.mjs` without the flag to create a versioned release asset.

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

- On Windows, choose **优化设置 → 客户端管理 → 一键排查** to compare Codex, Claude Code and Pi. Select a client name for details. The panel checks local configuration and summarizes activity over a rolling five-minute window. It refreshes every five seconds while open, with a manual **重新检测** option. Each row summarizes an observation within that period. Rows may relate to different requests, including background traffic. Older gateways may only expose configuration. Pi uses its own extension, so the panel checks completed attempts in the last 1 MiB of the local audit log and cannot verify the task response. **复制脱敏报告** copies a summary without prompts, credentials, paths or endpoints. The check makes no model calls and changes no settings. The CLI equivalent is `promptx diagnose`.
- Open **优化记录** to compare and copy the original prompt and rewrite. The page updates automatically while open. The local history contains the ten most recent successful automatic rewrites across clients, newest first. Failures, manual previews and delivery events are skipped. A rewrite does not guarantee upstream delivery. The rolling file `audit.recent-10.json` sits beside the full audit log in plain text. It is rebuilt from that log at startup and updated after each successful rewrite. Older audit entries remain available in the full log.
- Use **优化设置 → 客户端管理** to choose Codex, Claude Code and Pi separately. Each switch saves immediately. The master switch pauses optimization for all clients and remembers the selection across restarts and upgrades. Existing installations start with all clients selected. Model settings are shared.
- Disabling a client immediately passes new requests through, including requests to a cached local endpoint. Reopen Codex or Claude Code to load the changed endpoint. Pi checks its switch on each input. An unavailable client is grayed out. If one configuration cannot be updated, the other clients remain available. Fix the affected configuration and toggle it off and back on.
- Run `promptx gateway-stop` to stop PromptX and restore the original Codex/Claude endpoints, so those clients connect directly while PromptX is stopped. Run `promptx gateway-start` to start PromptX and enable replacement again.
- Reuse each current client request's model and authentication, or configure a separate rewrite model with an OpenAI Responses, OpenAI Chat Completions, or Anthropic Messages endpoint.
- Test a separately configured rewrite model with a fixed sample prompt before saving the settings.
- Remove the saved API key. Saving the removal switches PromptX to the client model.

Custom API keys are encrypted with Windows DPAPI for the current Windows account. The settings page is served only on loopback and uses a secret local URL. In client reuse mode, no separate key is stored.

## What happens to each message

The editor adapts the rewrite to the task. Simple questions can stay unchanged. For engineering work it clarifies the goal, known constraints and expected outcome, keeping missing facts as questions. The same model call can return a five-part self-check covering intent, context, constraints, wording and actionability. **优化记录** shows these judgments, changes and missing details when available. They are model estimates, independent of any company assessment. Only the edited prompt goes into the task input. Missing self-check fields do not trigger another call.

Only an enabled client with evidence of a new submission can start an automatic rewrite. Reopen existing clients after an upgrade to load updated hooks and extensions.

- Codex checks the most recently modified local transcript segment for the thread, including resumed desktop sessions. It matches the root turn, thread and text to a recent user event in the last 1 MiB. Composer and CLI exec turns qualify. Temporary sessions without a readable transcript can pass through unchanged.
- Claude Code uses a UserPromptSubmit hook. It sends the local gateway the session ID, prompt ID and a SHA-256 text fingerprint. The gateway accepts these signals for up to two minutes. The hook makes no model call.
- Pi requires interactive input. RPC, extension and unknown sources pass through.

If the client omits the signal, the signal expires or the text cannot be matched, PromptX forwards the request unchanged. Client versions and automated programs that emit the same events as a user can affect detection.

For a confirmed submission, the editor receives the latest text and bounded recent conversation. Embedded system reminders stay in the task request. PromptX validates the result and substitutes it before forwarding. Concurrent duplicates share a single rewrite. A fresh submission of the same text gets a new rewrite.

History, host control replies, compaction summaries and tool continuations cannot start a rewrite on their own. The gateway can reuse a cached replacement for a prior turn. A missing entry leaves the original history in place without a PromptX 422. A failed rewrite or validation of a confirmed submission still blocks that task and may return HTTP 422.

PromptX selects a reasoning setting for the rewrite call from the model ID and wire protocol. Known hybrid Claude, GLM, DeepSeek, Kimi and Qwen models can request disabled thinking on Anthropic Messages. Chat Completions uses the provider-specific switch or low effort. Responses uses low effort on supported GPT and o-series models and none on DeepSeek V4. Unknown combinations use the provider defaults. The task always keeps its own settings. Pi uses the same rules when the host exposes the payload callback.

If the gateway receives HTTP 400 or 422 explicitly rejecting the extra field, it can retry the rewrite without that field within the same deadline. This counts toward the three-call limit. Later attempts omit the rejected field. Gateway audit entries include the chosen field, any compatibility retry, response headers timing, first body bytes, completion and validation when available. Timing diagnostics omit prompt text, headers and raw responses.

For an independent model, select **独立改写模型**, enter an approved endpoint, model and key, then choose **测试模型**. The test reports its strategy and model request duration. Save to apply the same editor to all connected clients. The editor receives the original prompt and bounded recent text, which may contain confidential data. It uses separate credentials. Only the task request carries the original client's tools and attachments.

For Codex, Claude Code and Pi, each rewrite workflow allows up to three editor calls within 40 seconds. A shorter configured timeout takes precedence on the gateway. Temporary service failures such as HTTP 502, 503 and 504 use brief backoff. Authentication errors stop immediately. Concurrent gateway requests for the same submission share one workflow. Only validated successes are cached. A later request after failure can start another workflow and incur additional charges.

PromptX uses a small set of equivalent phrases and checks quantities, common file paths, command parameters and explicit restrictions. This mechanical check cannot prove semantic equivalence. Triple-backtick code blocks in the latest request are replaced with ordered placeholders for editing and restored locally before validation. The parser can repair a trailing comma or unescaped line break. If a check fails, the editor receives a shorter correction prompt with relevant omissions, followed by a minimal edit attempt when time permits. Every candidate must pass validation.

After a confirmed rewrite fails, PromptX blocks delivery to the task model. The gateway returns HTTP 422 and Pi stops the submission. The message is **优化失败，消息未发送，请重试**. Check the local audit log for the failure code and attempt details. Run `/reload` in an existing Pi session after updating the extension.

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
