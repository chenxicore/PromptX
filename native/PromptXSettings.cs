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
[assembly: AssemblyVersion("0.5.10.0")]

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
    private static Window window;
    private static bool savedEnabled;
    private static bool ready;
    private static bool busy;
    private static bool savedKey;
    private static string instance;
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
    private static void Main() {
        try {
            var app = new Application();
            var view = BuildWindow();
            view.Loaded += async (s,e) => await Connect();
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
                using (var response = await Http.GetAsync(Origin + "/healthz", cancellation.Token))
                {
                    if (!response.IsSuccessStatusCode) return false;
                    var data = Json.Deserialize<Dictionary<string, object>>(await response.Content.ReadAsStringAsync());
                    return data.ContainsKey("ok") && Convert.ToBoolean(data["ok"]) &&
                        data.ContainsKey("instance") && Convert.ToString(data["instance"]) == instance;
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
        Label("Version").Text = "v" + typeof(PromptXSettings).Assembly.GetName().Version.ToString(3);
        window.Width = Math.Min(window.Width, SystemParameters.WorkArea.Width);
        window.Height = Math.Min(window.Height, SystemParameters.WorkArea.Height);
        Find<RadioButton>("SettingsTab").Checked += (s,e) => Page(false);
        Find<RadioButton>("HistoryTab").Checked += (s,e) => Page(true);
        Find<RadioButton>("Client").Checked += (s,e) => Mode();
        Find<RadioButton>("Custom").Checked += (s,e) => Mode();
        Find<Button>("Service").Click += async (s,e) => await Connect();
        Find<Button>("Save").Click += async (s,e) => await Submit(false);
        Find<Button>("Test").Click += async (s,e) => await Submit(true);
        Find<Button>("Refresh").Click += (s,e) => LoadHistory();
        Find<Button>("Update").Click += async (s,e) => await PromptXUpdate.Check(window, Find<Button>("Update"));
        historyTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
        historyTimer.Tick += (s,e) => LoadHistory(onlyWhenChanged: true);
        window.Closed += (s,e) => historyTimer.Stop();
        Find<ListBox>("List").SelectionChanged += (s,e) => ShowRecord();
        Find<Button>("Copy0").Click += async (s,e) => await Copy(0);
        Find<Button>("Copy1").Click += async (s,e) => await Copy(1);
        Toggle.Click += async (s,e) => await Switch();
        Clear.Click += (s,e) => Hint();
        Key.PasswordChanged += (s,e) => Hint();
        Find<TextBox>("Address").TextChanged += (s,e) => Visible("AddressError", false);
        Find<TextBox>("Model").TextChanged += (s,e) => Visible("ModelError", false);
        Key.PasswordChanged += (s,e) => Visible("KeyError", false);
        SetBusy(false);
        return window;
    }

    private static void Page(bool history) {
        Visible("History", history); Visible("Settings", !history);
        Label("Heading").Text = history ? "优化记录" : "优化设置";
        if (history) {
            LoadHistory();
            historyTimer.Start();
        } else {
            historyTimer.Stop();
        }
    }
    private static void Hint() {
        Key.IsEnabled = Clear.IsChecked != true;
        Visible("KeyHint", Key.Password.Length == 0);
        Label("KeyHint").Text = !Key.IsEnabled ? "保存后切换回复用客户端模型" : savedKey ? "已加密保存，留空保留原密钥" : "输入 API Key";
        Find<Button>("Test").IsEnabled = ready && !busy && Key.IsEnabled;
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
        Hint();
    }
    private static void DisplaySwitch() {
        Toggle.IsChecked = savedEnabled;
        Label("SwitchLabel").Text = savedEnabled ? "已开启" : "已关闭";
        Label("Summary").Text = savedEnabled ? "发送前自动改写，保留原意和关键约束" : "当前保留原文，开启后将在发送前改写";
    }
    private static void ServiceStatus(bool ok) {
        Label("Health").Text = ok ? "本地服务在线" : "连接失败 · 重试";
        Find<System.Windows.Shapes.Ellipse>("Dot").Fill = ColorOf(ok ? "#16BA92" : "#DB5862");
        Find<Button>("Service").ToolTip = ok ? "检查本地服务状态" : "重新连接本地服务";
    }
    private static async Task Connect() {
        SetBusy(true);
        try {
            await EnsureGateway();
            if(!ready) await LoadSettings();
            else {
                var data = Json.Deserialize<Dictionary<string,object>>(await Get("/control/settings"));
                savedEnabled = Convert.ToBoolean(data["enabled"]);
                DisplaySwitch(); Note(Convert.ToString(data["message"]),false);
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
        savedEnabled = Convert.ToBoolean(data["enabled"]);
        var optimizer = (Dictionary<string,object>)data["optimizer"];
        Find<RadioButton>(Convert.ToString(optimizer["mode"]) == "custom" ? "Custom" : "Client").IsChecked = true;
        string protocol = Convert.ToString(optimizer["protocol"]);
        Find<ComboBox>("Protocol").SelectedIndex = protocol == "anthropic" ? 2 : protocol == "chat" ? 1 : 0;
        Find<TextBox>("Address").Text = Convert.ToString(optimizer["baseUrl"]);
        Find<TextBox>("Model").Text = Convert.ToString(optimizer["model"]);
        savedKey = Convert.ToBoolean(optimizer["hasApiKey"]);
        Clear.IsChecked = false; Clear.IsEnabled = savedKey;
        Key.Clear();
        var clients = new List<string>();
        foreach(var item in (IEnumerable)data["clients"]) clients.Add(Convert.ToString(item));
        DisplayClients(clients);
        DisplaySwitch(); Mode(); Hint();
        var pending = data.ContainsKey("pendingRestore") ? (ICollection)data["pendingRestore"] : null;
        if (pending != null && pending.Count > 0) Note(Convert.ToString(data["message"]),true);
        else Note("开关即时生效，切换后请重开 Codex 或 Claude Code。",false);
    }
    private static void DisplayClients(List<string> clients) {
        Visible("App0",clients.Contains("codex")); Visible("App1",clients.Contains("claude"));
        Visible("App2",clients.Contains("pi")); Visible("NoClients",clients.Count == 0);
    }
    private static async Task Switch() {
        SetBusy(true);
        try {
            bool next = Toggle.IsChecked == true;
            string body = Json.Serialize(new { enabled = next });
            var result = Json.Deserialize<Dictionary<string,object>>(await Post("/control/settings",body));
            savedEnabled = next;
            Note(Convert.ToString(result["message"]), false);
        } catch(Exception error) { Note(SafeMessage(error, "切换自动优化失败，请重试。"),true); }
        finally { DisplaySwitch(); SetBusy(false); }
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
                Note("模型测试成功，配置尚未保存。",false);
                MessageBox.Show(window,"测试成功 · " + result["model"] + "\n\n" + result["optimized_prompt"],"PromptX",MessageBoxButton.OK,MessageBoxImage.Information);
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
                        string client = record["client"] == "codex" ? "Codex" : record["client"] == "claude" ? "Claude Code" : record["client"];
                        string original = record["original_prompt"], optimized = record["optimized_prompt"];
                        string method = record["delivery"] == "replace_input" ? "发送前替换" : "旧版附加上下文";
                        items.Add(new Entry { Client=client, Time=date.LocalDateTime.ToString("MM-dd  HH:mm"),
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
        Label("Meta").Text = entry.Detail;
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
