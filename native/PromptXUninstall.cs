using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using Microsoft.Win32;

internal static class PromptXUninstall
{
    internal static void Request(Window owner)
    {
        try
        {
            string folder = DesktopInstall.RegisteredFolder();
            string source = typeof(PromptXUninstall).Assembly.Location;
            if (String.IsNullOrEmpty(folder) || !DesktopInstall.Same(Path.Combine(folder, "PromptX-Settings.exe"), source))
            {
                MessageBox.Show("没有找到此程序的安装记录。请使用新版安装包完成安装后再卸载。", "PromptX");
                return;
            }
            // Run outside the installation so Windows can release both installed EXEs.
            string copy = Path.Combine(Path.GetTempPath(), "PromptX-" + Guid.NewGuid().ToString("N") + ".tmp");
            File.Copy(source, copy);
            using (Process.Start(new ProcessStartInfo(copy, "--remove-desktop") {
                WorkingDirectory = Path.GetTempPath(), UseShellExecute = false
            })) { }
        }
        catch (Exception)
        {
            MessageBox.Show("无法打开卸载程序。请检查临时目录权限并重试。", "PromptX");
        }
    }

    internal static void Run()
    {
        bool acquired;
        using (var mutex = new Mutex(true, DesktopInstall.MutexName, out acquired))
        {
            if (!acquired) { MessageBox.Show("安装或卸载程序正在运行。", "PromptX"); return; }
            var folder = DesktopInstall.RegisteredFolder();
            if (String.IsNullOrWhiteSpace(folder)) return;
            var settings = Path.Combine(folder, "PromptX-Settings.exe");
            if (DesktopInstall.Same(typeof(PromptXUninstall).Assembly.Location, settings) ||
                AssemblyName.GetAssemblyName(settings).Version != typeof(PromptXUninstall).Assembly.GetName().Version) return;
            if (MessageBox.Show("请先退出 Codex、Claude Code 和其他使用 PromptX 的客户端。\n\n即使已关闭自动优化，正在运行的客户端仍可能使用本地网关。现在卸载可能导致它们反复断线，重启客户端可恢复直连。\n\n将恢复客户端直连，移除网关、快捷方式和登录自启，保留模型设置和优化记录。确定卸载吗？",
                "卸载 PromptX", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) != MessageBoxResult.Yes) return;
            try
            {
                Remove(folder, settings);
                MessageBox.Show("PromptX 已卸载。请重新打开 AI 客户端。", "PromptX");
            }
            catch (Exception)
            {
                MessageBox.Show("卸载未完成。请检查客户端配置和文件权限，关闭相关窗口后重试。若程序文件缺失，请先重新安装。", "PromptX", MessageBoxButton.OK, MessageBoxImage.Error);
            }
        }
    }

    private static void Remove(string folder, string settings)
    {
        string service = Path.Combine(folder, "promptx.exe");
        var state = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(DesktopInstall.StateFile));
        if (!DesktopInstall.Same(Convert.ToString(state["executable"]), service))
            throw new InvalidOperationException("Gateway belongs to another installation.");
        DesktopInstall.WaitForProgram(settings, true);
        using (var child = Process.Start(new ProcessStartInfo(service, "auto-uninstall --desktop") {
            WorkingDirectory = folder, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true
        }))
        {
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            if (!child.WaitForExit(30000) || child.ExitCode != 0)
                throw new InvalidOperationException("Client restoration failed.");
        }
        DesktopInstall.WaitForProgram(service, false);
        using (var run = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"))
            if (run != null && run.GetValue("PromptXGateway") != null) throw new IOException("Startup entry still exists.");
        DesktopInstall.SyncLinks(DesktopInstall.Menu, settings, false);
        DesktopInstall.SyncLinks(DesktopInstall.Desktop, settings, false);
        DesktopInstall.CleanUpdateCache();
        DesktopInstall.CleanRetiredGateways(folder);
        File.Delete(service);
        File.Delete(settings);
        Registry.CurrentUser.DeleteSubKey(DesktopInstall.RegistryPath, false);
        try { Directory.Delete(folder, false); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }
}
