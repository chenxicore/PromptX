using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using System.Reflection;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
[assembly: AssemblyVersion("0.5.27.0")]
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.7.2")]
[assembly: AssemblyProduct("PromptX")]
[assembly: AssemblyTitle("PromptX")]

internal static class PromptXSettings
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly HttpClient Http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(65) };
    private static string Root;
    private static string Origin;
    private static string HistoryPath;
    private static DateTime historyLastWriteUtc;
    private static long historyLength = -1;
    private static DispatcherTimer historyTimer;
    private static DispatcherTimer upgradeTimer;
    private static Window window;
    private static bool savedEnabled;
    private static readonly string[] ClientNames = { "codex", "claude", "pi" };
    private static readonly List<string> detected = new List<string>();
    private static readonly Dictionary<string,bool> selected = new Dictionary<string,bool>();
    private static readonly List<string> failed = new List<string>(), restoring = new List<string>();
    private static bool supportsClients;
    private static bool ready;
    private static bool busy;
    private static bool savedKey;
    private static string instance;
    private static string liveGatewayVersion;
    private static readonly string PackagedGatewayVersion = ReadGatewayVersion();
    private static string ReadGatewayVersion() {
        using (var reader = new StreamReader(Resource("gateway-version.txt"))) return reader.ReadToEnd().Trim();
    }
    private sealed class SettingsError : Exception {
        public SettingsError(string message, string field = null) : base(message) { Field = field; }
        public readonly string Field;
    }
    private static T Find<T>(string name) where T : class { return (T)window.FindName(name); }
    private static TextBlock Label(string name) { return Find<TextBlock>(name); }
    private static CheckBox Toggle { get { return Find<CheckBox>("Enabled"); } }
    private static bool IsCustom { get { return Find<RadioButton>("Custom").IsChecked == true; } }
    private static PasswordBox Key { get { return Find<PasswordBox>("Key"); } }
    private static CheckBox Clear { get { return Find<CheckBox>("ClearKey"); } }
    private static void Visible(string name, bool visible) { Find<UIElement>(name).Visibility = visible ? Visibility.Visible : Visibility.Collapsed; }
    private static Brush ColorOf(string hex) { return (Brush)new BrushConverter().ConvertFromString(hex); }
    private static Stream Resource(string name) { return typeof(PromptXSettings).Assembly.GetManifestResourceStream(name); }
    private static BitmapImage ImageFrom(string name) {
        var image = new BitmapImage();
        using (var stream = Resource(name)) {
            image.BeginInit(); image.CacheOption = BitmapCacheOption.OnLoad; image.StreamSource = stream; image.EndInit();
        }
        image.Freeze(); return image;
    }

    [STAThread]
    private static void Main(string[] args) {
        try {
            if (args.Length == 1 && args[0] == "--uninstall") { PromptXUninstall.Request(null); return; }
            if (args.Length == 1 && args[0] == "--remove-desktop") { PromptXUninstall.Run(); return; }
            var app = new Application();
            var view = BuildWindow();
            view.Loaded += async (s,e) => await Connect();
            // The updater starts Settings just before its own executable is released.
            view.Loaded += async (s,e) => {
                await Task.Delay(1500);
                await Task.Run(() => {
                    DesktopInstall.CleanUpdateCache();
                    DesktopInstall.CleanRetiredGateways(AppDomain.CurrentDomain.BaseDirectory);
                });
            };
            app.Run(view);
        } catch(Exception e) { MessageBox.Show(SafeMessage(e), "PromptX", MessageBoxButton.OK, MessageBoxImage.Error); }
    }

    private static async Task EnsureGateway()
    {
        string appData = Environment.GetEnvironmentVariable("APPDATA") ?? Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        string stateFile = Path.Combine(appData, "promptx", "gateway.json");
        if (!File.Exists(stateFile)) throw new SettingsError("尚未安装 PromptX 服务。请先运行安装程序。");
        Dictionary<string, object> state = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(stateFile, Encoding.UTF8));
        if (state.ContainsKey("auditPath")) HistoryPath = Path.ChangeExtension(Convert.ToString(state["auditPath"]), ".recent-10.json");
        int port = Convert.ToInt32(state["port"]);
        string token = Convert.ToString(state["token"]);
        Origin = "http://127.0.0.1:" + port;
        Root = Origin + "/" + token;
        instance = Convert.ToString(state["instance"]);
        if (!await GatewayIsRunning(instance))
        {
            string exe = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "promptx.exe");
            if (!File.Exists(exe)) throw new SettingsError("找不到后台程序。请重新安装 PromptX。");
            using (Process.Start(new ProcessStartInfo { FileName = exe, Arguments = "gateway-open-settings", CreateNoWindow = true, UseShellExecute = false })) { }
            for (int i = 0; i < 30; i++)
            {
                await Task.Delay(150);
                if (await GatewayIsRunning(instance)) return;
            }
            throw new SettingsError("本地服务启动失败。请检查端口是否被占用，或查看服务日志。");
        }
    }

    private static async Task<bool> GatewayIsRunning(string instance)
    {
        using (var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(500)))
        {
            try
            {
                using (var query = new HttpRequestMessage(HttpMethod.Get, Origin + "/healthz"))
                {
                    query.Headers.ConnectionClose = true;
                    using (var response = await Http.SendAsync(query, cancellation.Token)) {
                        if (!response.IsSuccessStatusCode) return false;
                        var data = Json.Deserialize<Dictionary<string, object>>(await response.Content.ReadAsStringAsync());
                        if (!data.ContainsKey("ok") || !Convert.ToBoolean(data["ok"]) ||
                            !data.ContainsKey("instance") || Convert.ToString(data["instance"]) != instance) return false;
                        liveGatewayVersion = data.ContainsKey("version") ? Convert.ToString(data["version"]) : null;
                        return true;
                    }
                }
            }
            catch (HttpRequestException) { return false; }
            catch (OperationCanceledException) { return false; }
            catch (ArgumentException) { return false; }
        }
    }

    private static Window BuildWindow() {
        using (var stream = Resource("Settings.xaml")) window = (Window)XamlReader.Load(stream);
        window.Icon = ImageFrom("mark.png");
        Find<Image>("Logo").Source = window.Icon;
        Find<Border>("Banner").Background = new ImageBrush(ImageFrom("banner.png")) { Stretch = Stretch.Fill };
        window.Width = Math.Min(window.Width, SystemParameters.WorkArea.Width);
        window.Height = Math.Min(window.Height, SystemParameters.WorkArea.Height);
        Find<RadioButton>("SettingsTab").Checked += (s,e) => Page("Settings", "优化设置");
        Find<RadioButton>("HistoryTab").Checked += (s,e) => Page("History", "优化记录");
        Find<RadioButton>("ManageTab").Checked += (s,e) => Page("Manage", "应用管理");
        Find<RadioButton>("Client").Checked += (s,e) => Mode();
        Find<RadioButton>("Custom").Checked += (s,e) => Mode();
        Find<Button>("Service").Click += async (s,e) => await Connect();
        Find<Button>("Save").Click += async (s,e) => await Submit(false);
        Find<Button>("Test").Click += async (s,e) => await Submit(true);
        BuildDiagnosisGrid();
        diagnosisTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(5) };
        diagnosisTimer.Tick += async (s,e) => {
            if (Find<CheckBox>("DiagLive").IsChecked == true && window.WindowState != WindowState.Minimized)
                await Diagnose(true, true);
        };
        window.Closed += (s,e) => { diagnosisRun++; diagnosisTimer.Stop(); };
        Find<Button>("Diagnose").Click += async (s,e) => await Diagnose(false);
        Find<Button>("DiagRetry").Click += async (s,e) => await Diagnose(true);
        Find<Button>("DiagClose").Click += (s,e) => CloseDiagnosis();
        Find<Border>("DiagBackdrop").MouseLeftButtonDown += (s,e) => { e.Handled = true; CloseDiagnosis(); };
        Find<Button>("DiagCopy").Click += (s,e) => {
            try { Clipboard.SetText(diagnosticText); Find<Button>("DiagCopy").Content = "已复制"; }
            catch { Find<Button>("DiagCopy").Content = "复制失败，请重试"; }
        };
        Find<Button>("TestClose").Click += (s,e) => CloseTestResult();
        Find<Button>("TestDone").Click += (s,e) => CloseTestResult();
        Find<Border>("TestBackdrop").MouseLeftButtonDown += (s,e) => { e.Handled = true; CloseTestResult(); };
        window.PreviewKeyDown += (s,e) => {
            if (e.Key == System.Windows.Input.Key.Escape && Find<Grid>("Diagnosis").IsVisible) {
                e.Handled = true;
                CloseDiagnosis();
            }
            if (e.Key == System.Windows.Input.Key.Escape && Find<Grid>("TestOverlay").IsVisible) {
                e.Handled = true;
                CloseTestResult();
            }
        };
        Find<Button>("Refresh").Click += (s,e) => LoadHistory();
        Label("Version").Text = "当前版本  v" + DesktopInstall.VersionText;
        Label("Version").ToolTip = AppDomain.CurrentDomain.BaseDirectory;
        var installedFile = typeof(PromptXSettings).Assembly.Location;
        var installedFolder = Path.GetDirectoryName(installedFile);
        Label("InstallPath").Text = installedFolder;
        Label("DefaultPath").Text = "默认安装位置  " + DesktopInstall.DefaultFolder;
        Find<Button>("OpenFolder").Click += (s,e) => {
            try { Process.Start(new ProcessStartInfo(installedFolder) { UseShellExecute = true }); }
            catch (Exception) { Label("ManageStatus").Text = "无法打开安装目录，请检查文件夹权限。"; }
        };
        Find<Button>("RepairLinks").Click += (s,e) => {
            try {
                if (!DesktopInstall.Same(installedFolder, DesktopInstall.RegisteredFolder())) {
                    Label("ManageStatus").Text = "请从已安装的 PromptX 中修复快捷方式。";
                    return;
                }
                bool desktop = Find<CheckBox>("DesktopLink").IsChecked == true;
                bool menuOk = DesktopInstall.SyncLinks(DesktopInstall.Menu, installedFile, true);
                bool desktopOk = DesktopInstall.SyncLinks(DesktopInstall.Desktop, installedFile, desktop);
                Label("ManageStatus").Text = menuOk && desktopOk ? "快捷方式已更新。"
                    : "部分入口无法更新，请检查同名快捷方式和文件夹权限。";
            } catch (Exception) { Label("ManageStatus").Text = "无法更新快捷方式，请检查安装目录和访问权限。"; }
        };
        Find<Button>("Update").Click += async (s,e) => {
            Find<RadioButton>("ManageTab").IsChecked = true;
            SetBusy(true);
            try { await PromptXUpdate.Check(window, Find<Button>("Update"), Label("UpdateStatus")); }
            finally { SetBusy(false); }
        };
        Find<Button>("Uninstall").Click += (s,e) => PromptXUninstall.Request(window);
        historyTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
        upgradeTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(8) };
        upgradeTimer.Tick += async (s,e) => await RetryUpgrade();
        window.Closed += (s,e) => upgradeTimer.Stop();
        historyTimer.Tick += (s,e) => LoadHistory(onlyWhenChanged: true);
        window.Closed += (s,e) => historyTimer.Stop();
        Find<ListBox>("List").SelectionChanged += (s,e) => ShowRecord();
        Find<Button>("Copy0").Click += async (s,e) => await Copy(0);
        Find<Button>("Copy1").Click += async (s,e) => await Copy(1);
        Toggle.Click += async (s,e) => await Switch();
        foreach (string name in ClientNames) {
            string client = name;
            Find<CheckBox>("Switch" + client).Click += async (s,e) => await Switch(client);
        }
        Clear.Click += (s,e) => Hint();
        Key.PasswordChanged += (s,e) => Hint();
        Find<TextBox>("Address").TextChanged += (s,e) => Visible("AddressError", false);
        Find<TextBox>("Model").TextChanged += (s,e) => Visible("ModelError", false);
        Key.PasswordChanged += (s,e) => Visible("KeyError", false);
        SetBusy(false);
        return window;
    }

    private static void Page(string page, string heading) {
        Visible("History", page == "History");
        Visible("Settings", page == "Settings");
        Visible("Manage", page == "Manage");
        Label("Heading").Text = heading;
        if (page == "Manage") {
            Find<CheckBox>("DesktopLink").IsChecked = DesktopInstall.HasShortcut(
                DesktopInstall.Desktop, typeof(PromptXSettings).Assembly.Location);
            Label("ManageStatus").Text = "";
        }
        if (page == "History") {
            LoadHistory();
            historyTimer.Start();
        } else {
            historyTimer.Stop();
        }
    }
    private static void Hint() {
        Key.IsEnabled = Clear.IsChecked != true;
        Visible("KeyHint", Key.Password.Length == 0);
        Label("KeyHint").Text = Clear.IsChecked == true ? "保存后切换回复用客户端模型" : savedKey ? "已加密保存，留空保留原密钥" : "输入 API Key";
        Find<Button>("Test").IsEnabled = ready && !busy && Clear.IsChecked != true;
    }
    private static void Mode() {
        ClearFieldErrors();
        Visible("Fields", IsCustom); Visible("Flow", !IsCustom); Visible("Test", IsCustom);
        if (ready && !busy) Note("点击保存设置后，新的模型选择才会生效。",false);
    }
    private static void Note(string text, bool error) {
        Label("Status").Text = text;
        Label("Status").Foreground = ColorOf(error ? "#B63347" : "#606C86");
    }
    private static void ClearFieldErrors() {
        foreach (var name in new[] { "AddressError", "ModelError", "KeyError" })
            Visible(name, false);
    }
    private static void SetBusy(bool value) {
        busy = value;
        foreach(string name in new string[] { "Enabled", "ModelPanel", "Fields", "Save" })
            Find<UIElement>(name).IsEnabled = ready && !busy;
        Find<Button>("Service").IsEnabled = !busy;
        Find<Button>("Diagnose").IsEnabled = !busy;
        Find<Button>("Update").IsEnabled = Find<Button>("Uninstall").IsEnabled = !busy;
        Find<Button>("RepairLinks").IsEnabled = !busy;
        foreach (string name in ClientNames)
            Find<CheckBox>("Switch" + name).IsEnabled = ready && !busy && supportsClients && detected.Contains(name);
        Hint();
    }
    private static void DisplaySwitch() {
        Toggle.IsChecked = savedEnabled;
        Label("SwitchLabel").Text = savedEnabled ? "已开启" : "已关闭";
        int count = 0;
        foreach (string name in ClientNames) {
            bool present = detected.Contains(name);
            bool on = present && selected.ContainsKey(name) && selected[name];
            Find<CheckBox>("Switch" + name).IsChecked = on;
            var label = Label("State" + name);
            bool active = on && savedEnabled && !failed.Contains(name);
            if (active) count++;
            label.Text = !present ? "未检测到" : !supportsClients ? "等待网关更新" :
                restoring.Contains(name) ? "恢复直连中" : failed.Contains(name) ? "接入失败" :
                !on ? "已关闭" : active ? "已开启" : "等待总开关";
            label.Foreground = ColorOf(failed.Contains(name) || restoring.Contains(name) ? "#BF6324" : active ? "#177A69" : "#66718A");
        }
        Label("ClientHint").Text = !supportsClients ? "新版网关启动后可单独设置" : savedEnabled ? "开关自动保存" : "可预先选择，总开关开启后生效";
        Label("Summary").Text = !savedEnabled ? "当前保留原文，已记住客户端选择" :
            !supportsClients ? "发送前自动改写" : count == 0 ? "当前没有客户端启用优化" : "已为 " + count + " 个客户端开启发送前改写";
    }
    private static void ReadSwitches(Dictionary<string,object> data) {
        savedEnabled = Convert.ToBoolean(data["enabled"]);
        supportsClients = data.ContainsKey("clientEnabled");
        var prefs = supportsClients ? (Dictionary<string,object>)data["clientEnabled"] : null;
        detected.Clear(); failed.Clear(); restoring.Clear();
        foreach (var item in (IEnumerable)data["clients"]) detected.Add(Convert.ToString(item));
        if (data.ContainsKey("pendingEnable")) foreach (var item in (IEnumerable)data["pendingEnable"]) failed.Add(Convert.ToString(item));
        if (data.ContainsKey("pendingRestore")) foreach (var item in (IEnumerable)data["pendingRestore"]) restoring.Add(Convert.ToString(item));
        foreach (string name in ClientNames) selected[name] = prefs == null || !prefs.ContainsKey(name) || Convert.ToBoolean(prefs[name]);
        DisplayClients(detected);
        DisplaySwitch();
        Note(Convert.ToString(data["message"]), failed.Count + restoring.Count > 0);
    }
    private static void ServiceStatus(bool ok) {
        Version active;
        bool pending = ok && Version.TryParse(liveGatewayVersion, out active) && active < new Version(PackagedGatewayVersion);
        if (pending && window.IsVisible) upgradeTimer.Start(); else upgradeTimer.Stop();
        Label("Health").Text = !ok ? "连接失败 · 重试" : pending ? "等待空闲更新网关" : "本地服务在线";
        Find<System.Windows.Shapes.Ellipse>("Dot").Fill = ColorOf(ok ? "#16BA92" : "#DB5862");
        Find<Button>("Service").ToolTip = pending ? "当前网关 v" + liveGatewayVersion + "。保持设置打开，空闲后自动切换到 v" + PackagedGatewayVersion + "。"
            : ok ? "检查本地服务状态" : "重新连接本地服务";
    }
    private static bool TryUpgrade() {
        bool owner;
        using (var mutex = new Mutex(true, DesktopInstall.MutexName, out owner)) {
            if (!owner) return false;
            try {
                var exe = Path.Combine(Path.GetDirectoryName(typeof(PromptXSettings).Assembly.Location), "promptx.exe");
                using (var child = Process.Start(new ProcessStartInfo(exe, "gateway-upgrade") {
                    CreateNoWindow = true, UseShellExecute = false
                })) {
                    if (!child.WaitForExit(60000) || child.ExitCode != 0) throw new IOException();
                    return true;
                }
            } finally { mutex.ReleaseMutex(); }
        }
    }
    private static async Task RetryUpgrade() {
        if (busy || !ready || !window.IsVisible) return;
        upgradeTimer.Stop();
        SetBusy(true);
        try {
            if (!await Task.Run(() => TryUpgrade())) { if (window.IsVisible) upgradeTimer.Start(); return; }
            if (!window.IsVisible) return;
            if (!await GatewayIsRunning(instance)) throw new IOException();
            ServiceStatus(true);
            if (liveGatewayVersion == PackagedGatewayVersion) {
                ReadSwitches(Json.Deserialize<Dictionary<string,object>>(await Get("/control/settings")));
                if (failed.Count == 0 && restoring.Count == 0) Note("本地网关已更新至 v" + liveGatewayVersion + "。", false);
                DesktopInstall.CleanRetiredGateways(AppDomain.CurrentDomain.BaseDirectory);
            }
        } catch {
            ServiceStatus(false);
            Label("Health").Text = "网关更新待重试";
            Note("未能确认新版网关已启动。请点击右上角重试。", true);
        } finally { SetBusy(false); }
    }
    private static async Task Connect() {
        SetBusy(true);
        try {
            await EnsureGateway();
            if(!ready) await LoadSettings();
            else {
                var data = Json.Deserialize<Dictionary<string,object>>(await Get("/control/settings"));
                ReadSwitches(data);
            }
            ready = true; ServiceStatus(true);
        } catch(Exception error) {
            ServiceStatus(false);
            Label("SwitchLabel").Text = "未连接";
            Label("Summary").Text = "请检查本地服务后重试";
            Note(SafeMessage(error, "无法读取本地设置，请点击右上角重试。"), true);
            ready = false;
        } finally { SetBusy(false); }
    }

    private static async Task LoadSettings() {
        var data = Json.Deserialize<Dictionary<string,object>>(await Get("/control/settings"));
        ReadSwitches(data);
        var optimizer = (Dictionary<string,object>)data["optimizer"];
        Find<RadioButton>(Convert.ToString(optimizer["mode"]) == "custom" ? "Custom" : "Client").IsChecked = true;
        string protocol = Convert.ToString(optimizer["protocol"]);
        Find<ComboBox>("Protocol").SelectedIndex = protocol == "anthropic" ? 2 : protocol == "chat" ? 1 : 0;
        Find<TextBox>("Address").Text = Convert.ToString(optimizer["baseUrl"]);
        Find<TextBox>("Model").Text = Convert.ToString(optimizer["model"]);
        savedKey = Convert.ToBoolean(optimizer["hasApiKey"]);
        Clear.IsChecked = false; Clear.IsEnabled = savedKey;
        Key.Clear();
        Mode(); Hint();
    }
    private static void DisplayClients(List<string> clients) {
        Visible("App0",clients.Contains("codex")); Visible("App1",clients.Contains("claude"));
        Visible("App2",clients.Contains("pi")); Visible("NoClients",clients.Count == 0);
    }
    private static async Task Switch(string client = null) {
        SetBusy(true);
        try {
            string body = client == null ? Json.Serialize(new { enabled = Toggle.IsChecked == true }) :
                Json.Serialize(new { clientEnabled = new Dictionary<string,bool> { { client, Find<CheckBox>("Switch" + client).IsChecked == true } } });
            var result = Json.Deserialize<Dictionary<string,object>>(await Post("/control/settings",body));
            if (!result.ContainsKey("clients")) result = Json.Deserialize<Dictionary<string,object>>(await Get("/control/settings"));
            ReadSwitches(result);
            if (client != null && !supportsClients) Note("请在新版网关启动后再设置客户端。", true);
            else if (failed.Count + restoring.Count == 0 && savedEnabled && client != null)
                Note(client == "pi" ? "Pi 设置已保存，下次输入生效。" :
                    selected[client] ? "已开启，请重开该客户端以加载优化配置。" : "已关闭。新消息原文透传，重开该客户端后直连。", false);
        } catch(Exception error) { Note(SafeMessage(error, "切换自动优化失败，请重试。"),true); }
        finally { DisplaySwitch(); SetBusy(false); }
    }
    private static int diagnosisRun;
    private static DispatcherTimer diagnosisTimer;
    private static int diagnosisCount;
    private static string diagnosisClient;
    private static Dictionary<string,string> lastDiagnosis;
    private static readonly string[] Stages = { "Setup", "Request", "Input", "Rewrite", "Response", "At" };
    private static readonly string[] StageNames = { "接入配置", "网关请求", "主动输入", "改写结果", "任务响应", "最近活动" };
    private static readonly Dictionary<string,TextBlock> cells = new Dictionary<string,TextBlock>();
    private static readonly Dictionary<string,Button> headers = new Dictionary<string,Button>();
    private static string ClientTitle(string name) {
        return name == "pi" ? "Pi" : name == "codex" ? "Codex" : "Claude Code";
    }
    private static void BuildDiagnosisGrid() {
        var grid = Find<Grid>("DiagGrid");
        for (int i = 0; i < ClientNames.Length; i++) {
            string name = ClientNames[i];
            var icon = (Border)Find<StackPanel>("App" + i).Children[0];
            var title = new StackPanel { Orientation = Orientation.Horizontal };
            title.Children.Add(new Border { Width = 21, Height = 21, Background = new VisualBrush(icon) });
            title.Children.Add(new TextBlock { Text = ClientTitle(name), Style = null, FontWeight = FontWeights.SemiBold,
                Margin = new Thickness(7,0,0,0), VerticalAlignment = VerticalAlignment.Center });
            var button = new Button { Content = title, Padding = new Thickness(0), Margin = new Thickness(3,0,3,4),
                ToolTip = "查看 " + ClientTitle(name) + " 的检测详情" };
            System.Windows.Automation.AutomationProperties.SetName(button, ClientTitle(name));
            button.Click += (s,e) => SelectDiagnosis(name);
            Grid.SetColumn(button, i+1);
            grid.Children.Add(button);
            headers[name] = button;
            for (int j = 0; j < Stages.Length; j++) {
                var text = new TextBlock { Style = null, FontSize = 13, HorizontalAlignment = HorizontalAlignment.Center,
                    VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis };
                Grid.SetColumn(text, i+1);
                Grid.SetRow(text, j+1);
                grid.Children.Add(text);
                cells[name + Stages[j]] = text;
            }
        }
    }
    private static void SelectDiagnosis(string name) {
        if (lastDiagnosis == null) return;
        diagnosisClient = name;
        foreach (var pair in headers) {
            bool chosen = pair.Key == name;
            pair.Value.Background = ColorOf(chosen ? "#EEEBFF" : "#FFFFFF");
            pair.Value.Foreground = ColorOf(chosen ? "#5437CE" : "#29334B");
            pair.Value.BorderBrush = ColorOf(chosen ? "#BDB2FA" : "#FFFFFF");
        }
        Label("DiagTitle").Text = ClientTitle(name) + "  ·  " + lastDiagnosis[name + "Status"];
        Label("DiagAction").Text = lastDiagnosis[name + "Detail"] + lastDiagnosis[name + "Action"];
    }
    private static string diagnosticText;
    private static void CloseDiagnosis() {
        diagnosisRun++;
        diagnosisTimer.Stop();
        lastDiagnosis = null;
        Visible("Diagnosis", false);
        Find<Grid>("MainPanel").IsEnabled = true;
        Find<Button>("Diagnose").Focus();
    }
    private static string ReadDiagnosis() {
        var folder = Path.GetDirectoryName(typeof(PromptXSettings).Assembly.Location);
        var exe = Path.Combine(folder, "promptx.exe");
        if (!File.Exists(exe)) exe = Path.Combine(folder, "promptx-win-x64.exe");
        var info = new ProcessStartInfo {
            FileName = exe, Arguments = "diagnose",
            CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true,
            StandardOutputEncoding = Encoding.UTF8
        };
        using (var process = Process.Start(info)) {
            var output = process.StandardOutput.ReadToEndAsync();
            if (!process.WaitForExit(8000) || process.ExitCode != 0 || !output.Wait(1000)) throw new IOException();
            return output.Result;
        }
    }
    private static void DisplayDiagnosis(Dictionary<string,string> data) {
        Label("DiagSummary").Text = data["gateway"] + "  ·  " + data["period"];
        var stamp = DateTime.Now.ToString("HH:mm:ss");
        var report = new StringBuilder("PromptX v" + DesktopInstall.VersionText + "  ·  " + Label("DiagSummary").Text + "  ·  " + stamp);
        bool changed = false;
        foreach (string client in ClientNames) {
            report.AppendLine().Append(ClientTitle(client)).Append(" · ").AppendLine(data[client + "Status"]);
            for (int j = 0; j < Stages.Length; j++) {
                string key = client + Stages[j];
                string value = data[key];
                bool activity = Stages[j] == "At";
                if (lastDiagnosis != null && lastDiagnosis[key] != value) changed = true;
                if (activity) value = value == "0" ? "—" : DateTimeOffset.FromUnixTimeMilliseconds(long.Parse(value)).LocalDateTime.ToString("HH:mm:ss");
                var cell = cells[key];
                string tone = activity ? "time" : data[key + "Tone"];
                cell.Text = (tone == "ok" ? "✓  " : tone == "check" ? "!  " : "") + value;
                cell.Foreground = ColorOf(tone == "ok" ? "#137760" : tone == "check" ? "#B14D0C" :
                    tone == "info" ? "#5756B8" : tone == "time" ? "#353D58" : "#737E94");
                cell.FontWeight = tone == "check" ? FontWeights.SemiBold : FontWeights.Normal;
                report.Append(StageNames[j]).Append(" ").Append(value).Append("  ");
            }
            report.AppendLine().Append(data[client + "Detail"]).Append(data[client + "Action"]);
        }
        Label("DiagUpdated").Text = "第 " + (++diagnosisCount) + " 次检测  ·  " + stamp;
        Label("DiagFeedback").Text = lastDiagnosis == null ? "点击客户端名称查看详情" :
            changed ? "检测完成，状态已更新" : "检测完成，未发现新变化";
        lastDiagnosis = data;
        SelectDiagnosis(diagnosisClient);
        diagnosticText = report.ToString();
        Visible("DiagChecks", true);
        Find<Button>("DiagCopy").IsEnabled = true;
    }
    private static async Task Diagnose(bool retry, bool automatic = false) {
        diagnosisTimer.Stop();
        int run = ++diagnosisRun;
        if (!retry) {
            diagnosisCount = 0;
            diagnosisClient = "claude";
            Find<Grid>("MainPanel").IsEnabled = false;
            Visible("Diagnosis", true);
            Find<Button>("DiagClose").Focus();
            Find<ScrollViewer>("DiagScroll").ScrollToTop();
            Visible("DiagChecks", false);
            Label("DiagSummary").Text = "正在检查本地配置和网关…";
            Label("DiagUpdated").Text = "";
            Label("DiagTitle").Text = "只读检查";
            Label("DiagAction").Text = "排查不会调用模型或修改配置。";
        }
        Find<Button>("DiagRetry").IsEnabled = Find<Button>("DiagCopy").IsEnabled = false;
        Find<Button>("DiagCopy").Content = "复制脱敏报告";
        if (!automatic) {
            Find<Button>("DiagRetry").Content = "检测中…";
            Label("DiagFeedback").Text = "正在更新检测结果…";
        }
        try {
            var raw = await Task.Run(() => ReadDiagnosis());
            if (run == diagnosisRun) DisplayDiagnosis(Json.Deserialize<Dictionary<string,string>>(raw));
        } catch {
            if (run != diagnosisRun) return;
            Visible("DiagChecks", false);
            lastDiagnosis = null;
            Label("DiagUpdated").Text = "";
            Label("DiagSummary").Text = "未能完成检查";
            Label("DiagTitle").Text = "排查失败";
            Label("DiagFeedback").Text = "检测失败，请重试";
            Label("DiagAction").Text = "请确认安装目录中的 promptx.exe 可用且与设置程序版本一致，再重新检测。";
        } finally {
            if (run == diagnosisRun) {
                Find<Button>("DiagRetry").IsEnabled = true;
                Find<Button>("DiagRetry").Content = "重新检测";
                diagnosisTimer.Start();
            }
        }
    }
    private static void ShowTestResult(Dictionary<string,object> result) {
        object value;
        string original = result.TryGetValue("original_prompt", out value) ? Convert.ToString(value) : "";
        string output = Convert.ToString(result["optimized_prompt"]);
        bool hasInput = !String.IsNullOrWhiteSpace(original);
        bool unchanged = hasInput && original.Trim() == output.Trim();
        Label("TestModel").Text = Convert.ToString(result["model"]);
        Label("TestModel").ToolTip = Label("TestModel").Text;
        Label("TestCaption").Text = hasInput ? "测试消息" : "改写结果";
        Label("TestInput").Text = hasInput ? original : output;
        Visible("TestUnchanged", unchanged);
        Visible("TestRewrite", hasInput && !unchanged);
        Label("TestOutput").Text = output;
        Label("TestStrategy").Text = result.TryGetValue("strategy", out value) ? Convert.ToString(value) : "";
        Visible("TestStrategyRow", Label("TestStrategy").Text.Length > 0);
        bool timed = result.TryGetValue("elapsed_ms", out value) && value != null;
        Label("TestTime").Text = timed ? (Convert.ToDouble(value) / 1000).ToString("0.00") + " 秒" : "";
        Visible("TestTimeRow", timed);
        Find<ScrollViewer>("TestSample").ScrollToTop();
        Find<Grid>("MainPanel").IsEnabled = false;
        Visible("TestOverlay", true);
        Find<Button>("TestDone").Focus();
    }
    private static void CloseTestResult() {
        Visible("TestOverlay", false);
        Find<Grid>("MainPanel").IsEnabled = true;
        Find<Button>("Test").Focus();
    }
    private static async Task Submit(bool test) {
        ClearFieldErrors();
        SetBusy(true);
        string errorField = null;
        try {
            int index = Find<ComboBox>("Protocol").SelectedIndex;
            var optimizer = new {
                mode = IsCustom ? "custom" : "client",
                protocol = index == 2 ? "anthropic" : index == 1 ? "chat" : "responses",
                baseUrl = Find<TextBox>("Address").Text.Trim(),
                model = Find<TextBox>("Model").Text.Trim(),
                apiKey = IsCustom ? Key.Password : "", clearApiKey = IsCustom && Clear.IsChecked == true
            };
            if (IsCustom && !optimizer.clearApiKey && optimizer.baseUrl.Length == 0)
                throw new SettingsError("请输入模型服务地址。", "Address");
            Note(test ? "正在测试模型连接…" : "正在保存…", false);
            string response = await Post(test ? "/control/test-model" : "/control/settings",Json.Serialize(new { optimizer }));
            if (test) {
                var result = Json.Deserialize<Dictionary<string,object>>(response);
                Note("测试通过，已保存的设置未变。", false);
                ShowTestResult(result);
            } else { await LoadSettings(); Note("模型设置已保存。",false); }
        } catch (Exception error) {
            var settingsError = error as SettingsError;
            if (IsCustom && settingsError != null && settingsError.Field != null) {
                errorField = settingsError.Field;
                Label(errorField + "Error").Text = settingsError.Message;
                Visible(errorField + "Error", true);
                Note("", false);
            } else {
                Note(SafeMessage(error, test ? "模型测试失败，请检查配置后重试。" : "保存失败，请检查设置后重试。"), true);
            }
        } finally {
            SetBusy(false);
            if (errorField != null) {
                var field = Find<Control>(errorField);
                field.Focus();
                Label(errorField + "Error").BringIntoView();
            }
        }
    }

    public sealed class Entry {
        public string Time { get; set; }
        public string Client { get; set; }
        public string Preview { get; set; }
        public string Original, Optimized, Detail, Timestamp;
        public Dictionary<string,string> Record;
    }
    private static void LoadHistory(bool onlyWhenChanged = false) {
        var list = Find<ListBox>("List");
        var selected = list.SelectedItem as Entry;
        var items = new List<Entry>();
        string message = "还没有优化记录，成功改写后会显示在这里。";
        try {
            var snapshot = String.IsNullOrEmpty(HistoryPath) ? null : new FileInfo(HistoryPath);
            bool exists = snapshot != null && snapshot.Exists;
            var lastWrite = exists ? snapshot.LastWriteTimeUtc : DateTime.MinValue;
            long length = exists ? snapshot.Length : -1;
            if (onlyWhenChanged && lastWrite == historyLastWriteUtc && length == historyLength) return;
            if (exists) {
                var serializer = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue };
                using (var file = new FileStream(HistoryPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var reader = new StreamReader(file, Encoding.UTF8)) {
                    foreach(var record in serializer.Deserialize<List<Dictionary<string,string>>>(reader.ReadToEnd())) {
                        DateTimeOffset date;
                        DateTimeOffset.TryParse(record["timestamp"],out date);
                        string client = record["client"] == "codex" ? "Codex" : record["client"] == "claude" ? "Claude Code" : record["client"] == "pi" ? "Pi" : record["client"];
                        string original = record["original_prompt"], optimized = record["optimized_prompt"];
                        string method = record["delivery"] == "replace_input" ? "发送前替换" : "旧版附加上下文";
                        items.Add(new Entry { Record=record, Client=client, Time=date.LocalDateTime.ToString("MM-dd  HH:mm"),
                          Timestamp=record["timestamp"], Original=original, Optimized=optimized, Preview=original.Replace("\r"," ").Replace("\n"," ").Trim(),
                          Detail=client + "   ·   " + date.LocalDateTime.ToString("yyyy-MM-dd HH:mm:ss") + "   ·   " + method + (original == optimized ? "   ·   保留原文" : "") });
                        if (items.Count >= 10) break;
                    }
                }
            }
            historyLastWriteUtc = lastWrite;
            historyLength = length;
        } catch {
            if (onlyWhenChanged) return;
            items.Clear();
            historyLength = -1;
            message = "暂时无法读取本地记录，稍后会自动重试。";
        }
        Label("Count").Text = "显示最近 " + items.Count + " 条    ·    完整日志保存在本机";
        Label("EmptyText").Text = message;
        Visible("Empty",items.Count == 0); Visible("Compare",items.Count > 0);
        list.ItemsSource = items;
        if (items.Count > 0) {
            int index = selected == null ? 0 : items.FindIndex(item =>
                item.Timestamp == selected.Timestamp && item.Client == selected.Client &&
                item.Original == selected.Original && item.Optimized == selected.Optimized);
            list.SelectedIndex = Math.Max(index, 0);
            list.ScrollIntoView(list.SelectedItem);
        }
    }
    private static void ShowRecord() {
        var entry = Find<ListBox>("List").SelectedItem as Entry;
        if(entry == null) return;
        Find<ScrollViewer>("CompareScroll").ScrollToTop();
        Label("Meta").Text = entry.Detail;
        var record = entry.Record;
        bool review = record.ContainsKey("level");
        Visible("Review", review);
        if (review) {
            string type = record["task"], level = record["level"];
            Label("ReviewType").Text = type + (level.Length == 0 ? "" : "   ·   " + level + "改写");
            string[] dimensions = { "意图清晰", "上下文", "约束精确", "语义准确", "可操作" };
            for (int i = 0; i < dimensions.Length; i++) {
                string value;
                if (!record.TryGetValue("check_" + dimensions[i], out value)) value = "未评估";
                var status = Label("Check" + i);
                status.Text = value;
                status.Foreground = (Brush)new BrushConverter().ConvertFromString(value == "待补充" ? "#A45710" :
                    value == "已改善" ? "#6241D4" : value == "已清楚" ? "#137966" : "#68758C");
            }
            Label("Improvements").Text = entry.Original.Trim() == entry.Optimized.Trim() ? "本次保留原文。" : record["improvements"];
            Label("Missing").Text = record["missing"].Length > 0 ? "待补充  ·  " + record["missing"] : "";
            Visible("Missing", record["missing"].Length > 0);
            Find<ScrollViewer>("ReviewScroll").ScrollToTop();
        }
        for(int i=0;i<2;i++) {
            var box = Find<TextBox>("Content"+i);
            box.Text = i == 0 ? entry.Original : entry.Optimized;
            box.ScrollToHome();
        }
    }
    private static async Task Copy(int index) {
        var button = Find<Button>("Copy"+index);
        object content = button.Content;
        button.IsEnabled = false;
        try { Clipboard.SetText(Find<TextBox>("Content"+index).Text); button.Content = "已复制"; }
        catch { button.Content = "复制失败"; }
        await Task.Delay(1200);
        button.Content = content; button.IsEnabled = true;
    }
    private static async Task<string> Get(string path)
    {
        return await Send(HttpMethod.Get, path, null);
    }

    private static async Task<string> Post(string path, string json)
    {
        return await Send(HttpMethod.Post, path, json);
    }

    private static async Task<string> Send(HttpMethod method, string path, string json)
    {
        using (var request = new HttpRequestMessage(method, Root + path))
        {
            request.Headers.ConnectionClose = true;
            request.Headers.Add("Origin", Origin);
            if (json != null) request.Content = new StringContent(json, Encoding.UTF8, "application/json");
            using (var response = await Http.SendAsync(request))
            {
                string body = await response.Content.ReadAsStringAsync();
                if (!response.IsSuccessStatusCode) throw ErrorFrom(body);
                return body;
            }
        }
    }

    private static SettingsError ErrorFrom(string body)
    {
        string code = "";
        try {
            var value = Json.Deserialize<Dictionary<string, object>>(body);
            if (value != null && value.ContainsKey("error")) code = value["error"] as string ?? "";
        } catch (ArgumentException) { }
          catch (InvalidOperationException) { }
        switch (code) {
            case "invalid_optimizer_endpoint":
                return new SettingsError("请输入以 https:// 或 http:// 开头的完整模型服务地址。", "Address");
            case "optimizer_endpoint_would_loop":
                return new SettingsError("请填写模型服务地址。这里不能填写 PromptX 自己的网关地址。", "Address");
            case "optimizer_model_required":
                return new SettingsError("请输入模型名称，最多 200 个字符。", "Model");
            case "optimizer_api_key_required":
                return new SettingsError("请输入模型服务的 API Key。", "Key");
            case "invalid_optimizer_protocol":
                return new SettingsError("请选择模型服务支持的接口类型。");
            case "save_key_removal_first":
                return new SettingsError("请先保存密钥清除操作。");
            case "select_custom_optimizer_model_first":
                return new SettingsError("请先选择并填写独立改写模型的配置。");
            case "client_model_http_400":
            case "client_model_http_422":
                return new SettingsError("模型服务拒绝了测试请求。请检查接口类型和模型名称。");
            case "client_model_http_401":
            case "client_model_http_403":
                return new SettingsError("模型服务认证失败。请检查 API Key 和模型访问权限。");
            case "client_model_http_404":
                return new SettingsError("模型服务找不到该接口或模型。请检查服务地址、接口类型和模型名称。");
            case "client_model_http_429":
                return new SettingsError("模型服务请求受限。请检查账户额度，或稍后再试。");
            case "client_model_timeout":
                return new SettingsError("模型服务响应超时，请稍后再试。");
            case "client_model_request_failed":
                return new SettingsError("模型服务请求失败。请检查服务地址和网络连接。");
            case "client_response_empty":
            case "client_response_incomplete":
            case "client_response_too_large":
                return new SettingsError("模型返回的内容无法使用，请检查接口配置或更换改写模型。");
            case "rewrite_validation_failed":
            case "invalid_model_json":
            case "invalid_rewrite_schema":
            case "excessive_expansion":
            case "invalid_binding":
            case "empty_binding_reference":
            case "unsupported_context_binding":
            case "empty_binding_resolution":
            case "numeric_constraint_lost":
            case "explicit_constraint_lost":
            case "historical_constraint_lost":
            case "code_block_changed":
                return new SettingsError("模型改写结果未通过校验，请重试或更换改写模型。");
            case "codex_config_missing":
            case "claude_config_missing":
                return new SettingsError("找不到客户端配置文件，请检查客户端是否已配置。");
            case "codex_endpoint_changed_manually":
            case "claude_endpoint_changed_manually":
            case "client_config_changed_during_update":
            case "client_config_rollback_failed":
                return new SettingsError("客户端配置发生变化，请检查客户端的模型服务地址。");
            case "gateway_stopping":
                return new SettingsError("本地服务正在关闭，请稍后重新连接。");
            case "settings_update_failed":
                return new SettingsError("保存设置失败。请检查客户端配置文件是否可读写，再试一次。");
            default:
                return new SettingsError(code.StartsWith("client_model_http_", StringComparison.Ordinal)
                    ? "模型服务返回错误，请检查模型配置或稍后再试。"
                    : "本地服务请求失败，请稍后再试。");
        }
    }

    private static string SafeMessage(Exception error, string fallback = "设置窗口出现错误，请重新打开 PromptX。")
    {
        var settingsError = error as SettingsError;
        if (settingsError != null) return settingsError.Message;
        if (error is OperationCanceledException) return "连接本地服务超时，请重试。";
        if (error is HttpRequestException) return "无法连接本地服务，请点击右上角重试。";
        return fallback;
    }

}
