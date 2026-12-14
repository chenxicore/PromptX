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

[assembly: AssemblyVersion("0.5.8.0")]
[assembly: AssemblyProduct("PromptX")]
[assembly: AssemblyTitle("PromptX 安装程序")]

internal static class PromptXSetup
{
    private static readonly string DirectoryPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PromptX");
    private static readonly string Service = Path.Combine(DirectoryPath, "promptx.exe");
    private static readonly string Settings = Path.Combine(DirectoryPath, "PromptX-Settings.exe");
    private static readonly string StateFile = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "promptx", "gateway.json");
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
    private static void Main()
    {
        bool owner;
        using (var mutex = new Mutex(true, @"Local\PromptXDesktopInstaller", out owner))
        {
            if (!owner) { MessageBox.Show("安装程序已打开，请切回原窗口。", "PromptX"); return; }
            try
            {
                var app = new Application();
                BuildWindow(File.Exists(StateFile) && File.Exists(Service));
                app.Run(window);
            }
            catch (Exception) { MessageBox.Show("安装程序无法打开，请重新下载安装包。", "PromptX"); }
        }
    }

    private static void BuildWindow(bool existing)
    {
        using (var stream = Resource("Setup.xaml")) window = (Window)XamlReader.Load(stream);
        window.Icon = ImageFrom("mark.png");
        Find<Border>("Hero").Background = new ImageBrush(ImageFrom("banner.png")) { Stretch = Stretch.Fill };
        var install = Find<Button>("Install");
        var toggle = Find<CheckBox>("Enable");
        if (existing)
        {
            toggle.Visibility = Visibility.Collapsed;
            Find<TextBlock>("OptionTitle").Text = "已安装 PromptX";
            Find<TextBlock>("Description").Text = "沿用当前的模型和优化开关。安装完成后可以直接在设置页调整。";
            install.Content = "检查安装并打开设置";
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
            install.IsEnabled = toggle.IsEnabled = desktop.IsEnabled = false;
            install.Content = "正在安装…";
            status.Foreground = Brushes.SlateGray;
            status.Text = "正在安装并检查客户端配置，请稍候。";
            try
            {
                string warning = await Task.Run(() => Install(enable, shortcut));
                if (warning.Length > 0)
                    MessageBox.Show(window, warning, "PromptX 安装提示", MessageBoxButton.OK, MessageBoxImage.Information);
                Process.Start(new ProcessStartInfo(Settings) { UseShellExecute = false, WorkingDirectory = DirectoryPath });
                busy = false;
                window.Close();
            }
            catch (Exception error)
            {
                busy = false;
                install.IsEnabled = toggle.IsEnabled = desktop.IsEnabled = true;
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

    private static void InstallFile(string target)
    {
        string name = Path.GetFileName(target);
        string staged = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var compressed = new GZipStream(Resource(name + ".gz"), CompressionMode.Decompress))
            using (var file = new FileStream(staged, FileMode.CreateNew, FileAccess.Write))
                compressed.CopyTo(file);
            if (!File.Exists(target)) { File.Move(staged, target); return; }
            if (Hash(staged) == Hash(target)) return;
            try { File.Replace(staged, target, null); }
            catch (IOException)
            {
                throw new SetupError(target == Settings
                    ? "请关闭 PromptX 设置窗口，再点重试。"
                    : "旧版后台程序正在运行。请先在设置中关闭优化，重开 AI 客户端后再更新。");
            }
        }
        finally { if (File.Exists(staged)) File.Delete(staged); }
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
            child.WaitForExit();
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

    private static bool AddShortcut(string folder)
    {
        try
        {
            if (String.IsNullOrWhiteSpace(folder)) return false;
            Directory.CreateDirectory(folder);
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            string link = Path.Combine(folder, "PromptX 设置.lnk");
            dynamic shortcut = shell.CreateShortcut(link);
            shortcut.TargetPath = Settings;
            shortcut.WorkingDirectory = DirectoryPath;
            shortcut.IconLocation = Settings + ",0";
            shortcut.Description = "设置提示词自动优化并查看最近记录";
            shortcut.Save();
            return File.Exists(link);
        }
        catch (Exception) { return false; }
    }

    private static string Install(bool enable, bool desktop)
    {
        Directory.CreateDirectory(DirectoryPath);
        bool initialized = File.Exists(Service) && File.Exists(StateFile)
            && File.Exists(Path.Combine(Path.GetDirectoryName(StateFile), "automatic.json"));
        InstallFile(Settings);
        InstallFile(Service);
        var notices = new List<string>();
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
        else Run("gateway-open-settings");

        if (!AddShortcut(Environment.GetFolderPath(Environment.SpecialFolder.Programs)))
            notices.Add(@"开始菜单快捷方式创建失败，可从 %LOCALAPPDATA%\PromptX 打开设置。");
        if (desktop && !AddShortcut(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory)))
            notices.Add("桌面快捷方式创建失败。");
        if (enable)
        {
            try { Run("gateway-start"); }
            catch (SetupError error) { notices.Add(error.Message); }
        }
        return String.Join(Environment.NewLine, notices);
    }
}
