using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;

[assembly: AssemblyVersion("0.5.27.0")]
[assembly: AssemblyProduct("PromptX")]
[assembly: AssemblyTitle("PromptX 安装程序")]

internal static class PromptXSetup
{
    private static string DirectoryPath = DesktopInstall.DefaultFolder;
    private static string Service { get { return Path.Combine(DirectoryPath, "promptx.exe"); } }
    private static string Settings { get { return Path.Combine(DirectoryPath, "PromptX-Settings.exe"); } }
    private static readonly string StateFile = DesktopInstall.StateFile;
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static bool busy;
    private static Window window;

    private class SetupError : Exception
    {
        public SetupError(string message) : base(message) { }
    }

    private static Stream Resource(string name)
    {
        return typeof(PromptXSetup).Assembly.GetManifestResourceStream(name);
    }

    private static BitmapImage ImageFrom(string name)
    {
        var image = new BitmapImage();
        using (var stream = Resource(name))
        {
            image.BeginInit();
            image.CacheOption = BitmapCacheOption.OnLoad;
            image.StreamSource = stream;
            image.EndInit();
        }
        return image;
    }

    private static T Find<T>(string name) where T : class
    {
        return (T)window.FindName(name);
    }

    [STAThread]
    private static void Main(string[] args)
    {
        bool owner;
        using (var mutex = new Mutex(true, DesktopInstall.MutexName, out owner))
        {
            if (!owner) { MessageBox.Show("安装程序已打开，请切回原窗口。", "PromptX"); return; }
            try
            {
                string registered = DesktopInstall.RegisteredFolder();
                DirectoryPath = registered ?? DesktopInstall.DefaultFolder;
                bool existing = registered != null || File.Exists(Settings) || File.Exists(Service);
                if (registered != null && Array.IndexOf(args, "--repair") < 0 && CanLaunchInstalledApp())
                {
                    OpenSettings();
                    return;
                }
                var app = new Application();
                BuildWindow(existing);
                if (existing && Find<Button>("Install").IsEnabled && Array.IndexOf(args, "--update") >= 0)
                    window.Loaded += (s, e) => Find<Button>("Install").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                app.Run(window);
            }
            catch (Exception) { MessageBox.Show("安装程序无法打开，请重新下载安装包。", "PromptX"); }
        }
    }

    private static bool CanLaunchInstalledApp()
    {
        if (!File.Exists(Settings) || !File.Exists(Service) || !File.Exists(StateFile)) return false;
        return AssemblyName.GetAssemblyName(Settings).Version >= typeof(PromptXSetup).Assembly.GetName().Version;
    }

    private static void OpenSettings()
    {
        Process.Start(new ProcessStartInfo(Settings) { UseShellExecute = false, WorkingDirectory = DirectoryPath });
    }

    private static void SetLocation(string path)
    {
        DirectoryPath = path;
        var location = Find<TextBox>("Location");
        location.Text = path;
        location.ToolTip = path;
        Find<Button>("ResetPath").Visibility = DesktopInstall.Same(path, DesktopInstall.DefaultFolder)
            ? Visibility.Collapsed : Visibility.Visible;
    }

    private static void BuildWindow(bool existing)
    {
        using (var stream = Resource("Setup.xaml")) window = (Window)XamlReader.Load(stream);
        window.Icon = ImageFrom("mark.png");
        Find<Border>("Hero").Background = new ImageBrush(ImageFrom("banner.png")) { Stretch = Stretch.Fill };
        var install = Find<Button>("Install");
        var toggle = Find<CheckBox>("Enable");
        var browse = Find<Button>("Browse");
        var reset = Find<Button>("ResetPath");
        var open = Find<Button>("OpenSettings");
        Find<TextBlock>("DefaultPath").Text = "默认安装位置  " + DesktopInstall.DefaultFolder;
        SetLocation(DirectoryPath);
        reset.Click += (s, e) => SetLocation(DesktopInstall.DefaultFolder);
        browse.Click += (s, e) => {
            if (existing)
            {
                try { Process.Start(new ProcessStartInfo(DirectoryPath) { UseShellExecute = true }); }
                catch (Exception) { Find<TextBlock>("Status").Text = "无法打开安装目录，请检查目录是否存在。"; }
                return;
            }
            using (var dialog = new System.Windows.Forms.FolderBrowserDialog()) {
                dialog.Description = "选择安装位置。程序会放在所选目录下的 PromptX 文件夹中。";
                dialog.SelectedPath = Path.GetDirectoryName(DirectoryPath);
                if (dialog.ShowDialog() != System.Windows.Forms.DialogResult.OK) return;
                string folder = dialog.SelectedPath;
                if (!DesktopInstall.Same(Path.GetFileName(folder), "PromptX")) folder = Path.Combine(folder, "PromptX");
                if (folder.Length > 190 || folder.StartsWith(@"\\") || File.Exists(Path.Combine(folder, "promptx.exe")) ||
                    File.Exists(Path.Combine(folder, "PromptX-Settings.exe"))) {
                    MessageBox.Show(window, "请选择路径较短、未安装 PromptX 的本地目录。", "PromptX");
                    return;
                }
                SetLocation(folder);
            }
        };
        if (existing)
        {
            reset.Visibility = Visibility.Collapsed;
            browse.Content = "打开目录";
            browse.IsEnabled = Directory.Exists(DirectoryPath);
            window.Title = "管理 PromptX";
            Find<TextBlock>("LocationTitle").Text = "当前安装位置";
            Find<CheckBox>("Desktop").IsChecked = DesktopInstall.HasShortcut(DesktopInstall.Desktop, Settings);
            toggle.Visibility = Visibility.Collapsed;
            Version current = File.Exists(Settings) ? AssemblyName.GetAssemblyName(Settings).Version : null;
            Version incoming = typeof(PromptXSetup).Assembly.GetName().Version;
            bool upgrade = current != null && current < incoming;
            bool older = current != null && current > incoming;
            Find<TextBlock>("OptionTitle").Text = current == null ? "修复 PromptX" : "已安装 v" + current.ToString(3)
                + (upgrade ? "   →   v" + DesktopInstall.VersionText : "");
            Find<TextBlock>("Description").Text = older ? "此安装包版本较旧，已阻止降级。请打开现有设置。"
                : "保留当前设置。安装后自动重启空闲网关，检测到连接时将延后切换。";
            Find<TextBlock>("Status").Text = "如需更改目录，请先退出 AI 客户端，卸载 PromptX 后再重新安装。";
            install.Content = older ? "已安装更高版本" : upgrade ? "更新并打开设置" : "修复安装";
            install.IsEnabled = !older;
            if (current != null && File.Exists(Service))
            {
                open.Visibility = Visibility.Visible;
                open.Click += (s, e) => {
                    try { OpenSettings(); window.Close(); }
                    catch (Exception) { Find<TextBlock>("Status").Text = "无法打开设置，请尝试修复安装。"; }
                };
            }
        }
        toggle.Checked += (s, e) =>
            Find<TextBlock>("Status").Text = "登录后后台服务自动启动。安装完成后，请重新打开正在使用的 AI 客户端。";
        toggle.Unchecked += (s, e) =>
            Find<TextBlock>("Status").Text = "安装后可随时在设置中开启优化。登录后后台服务自动启动。";
        window.Closing += (s, e) => e.Cancel = busy;
        install.Click += async (s, e) =>
        {
            if (busy) return;
            busy = true;
            bool enable = !existing && toggle.IsChecked == true;
            var desktop = Find<CheckBox>("Desktop");
            bool shortcut = desktop.IsChecked == true;
            var status = Find<TextBlock>("Status");
            reset.IsEnabled = open.IsEnabled = browse.IsEnabled = install.IsEnabled = toggle.IsEnabled = desktop.IsEnabled = false;
            install.Content = "正在安装…";
            status.Foreground = Brushes.SlateGray;
            status.Text = existing ? "正在更新程序并检查网关是否空闲…" : "正在安装并检查客户端配置，请稍候。";
            try
            {
                string warning = await Task.Run(() => Install(enable, shortcut));
                if (warning.Length > 0)
                    MessageBox.Show(window, warning, "PromptX 安装提示", MessageBoxButton.OK, MessageBoxImage.Information);
                OpenSettings();
                busy = false;
                window.Close();
            }
            catch (Exception error)
            {
                busy = false;
                reset.IsEnabled = open.IsEnabled = browse.IsEnabled = install.IsEnabled = toggle.IsEnabled = desktop.IsEnabled = true;
                install.Content = "重试";
                status.Foreground = Brushes.Firebrick;
                status.Text = error is SetupError ? error.Message :
                    "安装未完成。请检查磁盘空间和当前账户的写入权限，再试一次。";
            }
        };
    }

    private static string Hash(string path)
    {
        using (var file = File.OpenRead(path))
        using (var sha = SHA256.Create()) return Convert.ToBase64String(sha.ComputeHash(file));
    }

    private static void StageFile(string target, string staged)
    {
        string name = Path.GetFileName(target);
        using (var compressed = new GZipStream(Resource(name + ".gz"), CompressionMode.Decompress))
        using (var file = new FileStream(staged, FileMode.CreateNew, FileAccess.Write))
            compressed.CopyTo(file);
    }

    private static void SwapFile(string staged, string target, string backup)
    {
        if (File.Exists(target)) File.Replace(staged, target, backup);
        else File.Move(staged, target);
    }

    private static void RestoreFile(string target, string backup)
    {
        if (File.Exists(backup)) File.Replace(backup, target, null);
        else File.Delete(target);
    }

    private static void TryDelete(string path)
    {
        try { File.Delete(path); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    private static void WaitForProgram(string path, bool closeWindow)
    {
        try { DesktopInstall.WaitForProgram(path, closeWindow); }
        catch (IOException error) { throw new SetupError(error.Message); }
    }

    private static Dictionary<string,object> Run(string command)
    {
        var start = new ProcessStartInfo(Service, command) {
            WorkingDirectory = DirectoryPath, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        using (var child = Process.Start(start))
        {
            var output = child.StandardOutput.ReadToEndAsync();
            var errors = child.StandardError.ReadToEndAsync();
            if (!child.WaitForExit(command == "gateway-upgrade" ? 60000 : 30000))
                throw new SetupError("等待 PromptX 后台服务超时，请稍后重试。");
            if (child.ExitCode != 0)
            {
                if (errors.Result.Contains("EADDRINUSE"))
                    throw new SetupError("本地网关端口已被占用。请关闭占用该端口的程序后重试。");
                if (command == "gateway-start")
                    throw new SetupError("安装完成，自动优化开启失败。请检查客户端的模型地址后重试。");
                throw new SetupError("启动失败。请检查客户端配置文件和本地服务是否可用，然后重试。");
            }
            return Json.Deserialize<Dictionary<string,object>>(output.Result);
        }
    }

    private static List<string> SyncShortcuts(bool desktop)
    {
        var notices = new List<string>();
        if (!DesktopInstall.SyncLinks(DesktopInstall.Menu, Settings, true))
            notices.Add("开始菜单快捷方式未能全部更新，可从 " + DirectoryPath + " 打开设置。");
        if (!DesktopInstall.SyncLinks(DesktopInstall.Desktop, Settings, desktop))
            notices.Add("桌面快捷方式未能全部更新。");
        DesktopInstall.CleanUpdateCache();
        return notices;
    }

    private static string Install(bool enable, bool desktop)
    {
        Directory.CreateDirectory(DirectoryPath);
        bool initialized = File.Exists(Service) && File.Exists(StateFile)
            && File.Exists(Path.Combine(Path.GetDirectoryName(StateFile), "automatic.json"));
        InstallPrograms(initialized);
        var notices = new List<string>();
        if (initialized)
        {
            try { Run("upgrade-clients"); }
            catch (Exception) { notices.Add("未能更新 Claude Code 或 Pi 的输入检测，请检查客户端设置。"); }
        }
        if (!initialized)
        {
            var result = Run("init");
            var gateway = (Dictionary<string,object>)result["gateway"];
            if (!Convert.ToBoolean(gateway["startup"]))
                notices.Add("未能注册登录自启。请从开始菜单打开 PromptX 设置。");
            foreach (Dictionary<string,object> entry in (IEnumerable)gateway["unsupported"])
                notices.Add(Convert.ToString(entry["client"]) == "codex"
                    ? "Codex 需要可用的模型服务地址（base_url）才能接入。"
                    : "Claude Code 需要配置 ANTHROPIC_BASE_URL 才能接入。");
        }
        DesktopInstall.Register(DirectoryPath);
        notices.AddRange(SyncShortcuts(desktop));
        if (enable)
        {
            try { Run("gateway-start"); }
            catch (SetupError error) { notices.Add(error.Message); }
        }
        return String.Join(Environment.NewLine, notices);
    }

    private static void InstallPrograms(bool initialized)
    {
        string suffix = "." + Guid.NewGuid().ToString("N");
        string stagedSettings = Settings + suffix + ".tmp", stagedService = Service + suffix + ".tmp";
        string settingsBackup = Settings + suffix + ".bak", serviceBackup = Service + suffix + ".bak";
        bool settingsReplaced = false, serviceReplaced = false, upgradeAttempted = false, wasEnabled = false;
        try
        {
            StageFile(Settings, stagedSettings);
            StageFile(Service, stagedService);
            if (File.Exists(Settings))
            {
                Version current = AssemblyName.GetAssemblyName(Settings).Version;
                Version incoming = AssemblyName.GetAssemblyName(stagedSettings).Version;
                if (current > incoming) throw new SetupError("当前安装版本更新，请从开始菜单打开 PromptX 设置。");
            }
            bool newSettings = !File.Exists(Settings) || Hash(Settings) != Hash(stagedSettings);
            bool newService = !File.Exists(Service) || Hash(Service) != Hash(stagedService);
            if (newSettings)
            {
                WaitForProgram(Settings, true);
                SwapFile(stagedSettings, Settings, settingsBackup);
                settingsReplaced = true;
            }
            if (newService)
            {
                // Replace the image on disk without closing the listener used by open clients.
                // A sharing violation must abort the upgrade, never trigger a forced restart.
                try { SwapFile(stagedService, Service, serviceBackup); }
                catch (IOException) { throw new SetupError("无法替换网关文件，未停止当前服务。请退出 AI 客户端后重试。"); }
                catch (UnauthorizedAccessException) { throw new SetupError("网关文件被占用或无法写入，未停止当前服务。请检查目录权限后重试。"); }
                serviceReplaced = true;
            }
            if (initialized)
            {
                var state = Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(StateFile, Encoding.UTF8));
                wasEnabled = state.ContainsKey("enabled") && Convert.ToBoolean(state["enabled"]);
                upgradeAttempted = true;
                // A busy listener stays online. Settings will retry after the installer exits.
                Run("gateway-upgrade");
            }
            TryDelete(settingsBackup);
            TryDelete(serviceBackup);
            if (File.Exists(serviceBackup))
            {
                try { File.Move(serviceBackup, serviceBackup + ".retired"); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            DesktopInstall.CleanRetiredGateways(DirectoryPath);
        }
        catch
        {
            try
            {
                if (serviceReplaced) RestoreFile(Service, serviceBackup);
                if (settingsReplaced) RestoreFile(Settings, settingsBackup);
                if (upgradeAttempted) Run(wasEnabled ? "gateway-start" : "gateway-open-settings");
            }
            catch (Exception) { throw new SetupError("更新未完成，原版本备份仍在安装目录。请重新运行新版安装包。"); }
            throw;
        }
        finally
        {
            TryDelete(stagedSettings);
            TryDelete(stagedService);
        }
    }
}
