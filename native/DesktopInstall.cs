using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using Microsoft.Win32;

internal static class DesktopInstall
{
    internal const string MutexName = @"Local\PromptXDesktopInstaller";
    internal const string RegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\PromptX";
    internal static readonly string VersionText = typeof(DesktopInstall).Assembly.GetName().Version.ToString(3);
    internal static readonly string DefaultFolder = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PromptX");
    internal static readonly string Menu = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
    internal static readonly string Desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
    internal static readonly string UpdateCache = Path.Combine(Path.GetTempPath(), "PromptX-Updates");
    internal static readonly string StateFile = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "promptx", "gateway.json");

    internal static string RegisteredFolder()
    {
        using (var key = Registry.CurrentUser.OpenSubKey(RegistryPath))
            return key == null ? null : key.GetValue("InstallLocation") as string;
    }

    internal static void Register(string folder)
    {
        string settings = Path.Combine(folder, "PromptX-Settings.exe");
        using (var key = Registry.CurrentUser.CreateSubKey(RegistryPath))
        {
            key.SetValue("DisplayName", "PromptX");
            key.SetValue("DisplayVersion", VersionText);
            key.SetValue("Publisher", "chenxicore");
            key.SetValue("InstallLocation", folder);
            key.SetValue("DisplayIcon", "\"" + settings + "\",0");
            key.SetValue("UninstallString", "\"" + settings + "\" --uninstall");
            key.SetValue("NoModify", 1);
            key.SetValue("NoRepair", 1);
        }
    }

    internal static bool Same(string a, string b)
    {
        return String.Equals(a, b, StringComparison.OrdinalIgnoreCase);
    }

    private static readonly Regex ShortcutName = new Regex(
        @"\APromptX(?:[ -](?:设置|Settings))?(?:[ -]v?\d+\.\d+\.\d+)?(?: \(\d+\))?\.lnk\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern void SHChangeNotify(int change, uint flags, string path, IntPtr unused);
    private const int Created = 2, Deleted = 4, UpdatedDirectory = 0x1000, UpdatedItem = 0x2000;
    private const uint PathW = 0x0005, FlushNoWait = 0x3000;

    private static void Notify(int change, string path)
    {
        SHChangeNotify(change, PathW | FlushNoWait, path, IntPtr.Zero);
    }

    internal static bool OwnLink(string path, string settings)
    {
        if (!File.Exists(path) || !ShortcutName.IsMatch(Path.GetFileName(path))) return false;
        try
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return false;
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic link = shell.CreateShortcut(path);
            if (!String.IsNullOrEmpty((string)link.Arguments)) return false;
            string target = link.TargetPath;
            string legacy = Path.Combine(DefaultFolder, "PromptX-Settings.exe");
            return Same(target, settings) || (Same(target, legacy) && !File.Exists(legacy));
        }
        catch (COMException) { return false; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    internal static bool HasShortcut(string folder, string settings)
    {
        if (String.IsNullOrWhiteSpace(folder) || !Directory.Exists(folder)) return false;
        try
        {
            foreach (string path in Directory.EnumerateFiles(folder, "PromptX*.lnk"))
                if (OwnLink(path, settings)) return true;
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return false;
    }

    // Only retire old links after the replacement has been written and verified.
    internal static bool SyncLinks(string folder, string settings, bool create)
    {
        if (String.IsNullOrWhiteSpace(folder)) return !create;
        try
        {
            string main = Path.Combine(folder, "PromptX.lnk");
            if (create)
            {
                Directory.CreateDirectory(folder);
                bool existed = File.Exists(main);
                if (existed && !OwnLink(main, settings)) return false;
                dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
                dynamic shortcut = shell.CreateShortcut(main);
                shortcut.TargetPath = settings;
                shortcut.WorkingDirectory = Path.GetDirectoryName(settings);
                shortcut.IconLocation = settings + ",0";
                shortcut.Description = "设置提示词自动优化并查看最近记录";
                shortcut.Save();
                if (!OwnLink(main, settings)) return false;
                Notify(existed ? UpdatedItem : Created, main);
            }
            bool ok = RetireLinks(folder, settings, create ? main : null);
            if (Same(folder, Menu))
            {
                string legacyFolder = Path.Combine(folder, "PromptX");
                if (Directory.Exists(legacyFolder) && (File.GetAttributes(legacyFolder) & FileAttributes.ReparsePoint) == 0)
                    ok &= RetireLinks(legacyFolder, settings, null);
            }
            return ok;
        }
        catch (COMException) { return false; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private static bool RetireLinks(string folder, string settings, string keep)
    {
        if (!Directory.Exists(folder)) return true;
        bool ok = true;
        foreach (string link in Directory.GetFiles(folder, "PromptX*.lnk"))
        {
            if (Same(link, keep) || !OwnLink(link, settings)) continue;
            try { File.Delete(link); Notify(Deleted, link); }
            catch (IOException) { ok = false; }
            catch (UnauthorizedAccessException) { ok = false; }
        }
        Notify(UpdatedDirectory, folder);
        return ok;
    }

    internal static void CleanRetiredGateways(string folder)
    {
        try
        {
            foreach (var file in Directory.GetFiles(folder, "promptx.exe.*.bak.retired"))
            {
                if (!Regex.IsMatch(Path.GetFileName(file), @"\Apromptx\.exe\.[a-f0-9]{32}\.bak\.retired\z")) continue;
                try
                {
                    if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) == 0) File.Delete(file);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    internal static void CleanUpdateCache()
    {
        try
        {
            if (!Directory.Exists(UpdateCache) || (File.GetAttributes(UpdateCache) & FileAttributes.ReparsePoint) != 0) return;
            foreach (string file in Directory.GetFiles(UpdateCache, "*.exe"))
            {
                Guid id;
                if (!Guid.TryParseExact(Path.GetFileNameWithoutExtension(file), "N", out id)
                    || Same(file, typeof(DesktopInstall).Assembly.Location)) continue;
                try
                {
                    if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) continue;
                    var meta = FileVersionInfo.GetVersionInfo(file);
                    Version version;
                    if (meta.ProductName != "PromptX" || meta.FileDescription != "PromptX 安装程序"
                        || !Version.TryParse(meta.FileVersion, out version)
                        || version > typeof(DesktopInstall).Assembly.GetName().Version) continue;
                    File.Delete(file);
                    Notify(Deleted, file);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    internal static void WaitForProgram(string path, bool closeWindow)
    {
        foreach (var process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(path)))
        {
            using (process)
            {
                string activePath;
                try { activePath = process.MainModule.FileName; }
                catch (System.ComponentModel.Win32Exception) { continue; }
                catch (InvalidOperationException) { continue; }
                if (!Same(activePath, path)) continue;
                if (closeWindow) process.CloseMainWindow();
                if (!process.WaitForExit(6000))
                    throw new IOException(closeWindow ? "请关闭 PromptX 设置窗口后重试。" : "PromptX 后台服务还在关闭，请稍后重试。");
            }
        }
    }
}
