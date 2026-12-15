using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;

internal static class PromptXUpdate
{
    private const string Repository = "https://github.com/chenxicore/PromptX";
    private static readonly HttpClient Http = new HttpClient(
        new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(20) };
    private static readonly HttpClient Downloads = new HttpClient(
        new HttpClientHandler { AllowAutoRedirect = true }) { Timeout = TimeSpan.FromSeconds(20) };

    internal static Version ParseRelease(Uri uri)
    {
        var match = Regex.Match(uri.AbsoluteUri, "^" + Regex.Escape(Repository) + @"/releases/tag/v(\d+\.\d+\.\d+)$");
        Version version;
        if (!match.Success || !Version.TryParse(match.Groups[1].Value, out version))
            throw new InvalidDataException("GitHub 返回的发布地址或版本号格式异常。");
        return version;
    }

    private static void CheckResponse(HttpResponseMessage response)
    {
        if (response.IsSuccessStatusCode) return;
        int code = (int)response.StatusCode;
        if (code == 403 || code == 429)
            throw new InvalidDataException("GitHub 限制了此次请求（HTTP " + code + "），请稍后重试。");
        throw new InvalidDataException("GitHub 返回 HTTP " + code + "。");
    }

    internal static async Task<Version> LatestRelease()
    {
        using (var response = await Http.GetAsync(Repository + "/releases/latest", HttpCompletionOption.ResponseHeadersRead))
        {
            int status = (int)response.StatusCode;
            if (status >= 300 && status < 400 && response.Headers.Location != null)
                return ParseRelease(new Uri(new Uri(Repository + "/releases/latest"), response.Headers.Location));
            CheckResponse(response);
            throw new InvalidDataException("GitHub 未返回可识别的正式发布版本。");
        }
    }

    internal static string DescribeError(Exception error)
    {
        if (error is InvalidDataException) return error.Message;
        if (error is OperationCanceledException) return "连接或下载超时，请稍后重试。";
        if (error is UnauthorizedAccessException) return "无法写入临时目录，请检查访问权限。";
        if (error is IOException) return "读写更新文件失败，请检查磁盘空间和目录权限。";
        if (error is System.ComponentModel.Win32Exception) return "无法启动安装程序，请检查运行权限。";
        for (Exception cause = error; cause != null; cause = cause.InnerException)
        {
            var web = cause as WebException;
            if (web == null) continue;
            if (web.Status == WebExceptionStatus.SecureChannelFailure || web.Status == WebExceptionStatus.TrustFailure)
                return "无法与 GitHub 建立安全连接，请检查系统时间、证书和代理设置。";
            if (web.Status == WebExceptionStatus.NameResolutionFailure || web.Status == WebExceptionStatus.ProxyNameResolutionFailure)
                return "无法解析 GitHub 或代理地址，请检查 DNS 和代理设置。";
        }
        return "无法连接 GitHub，请检查网络和代理设置后重试。";
    }

    public static async Task Check(Window owner, Button button, TextBlock status)
    {
        string installer = null;
        bool started = false;
        button.IsEnabled = false;
        button.Content = "正在检查…";
        string stage = "检查更新";
        status.Foreground = System.Windows.Media.Brushes.SlateGray;
        status.Text = "正在查询 GitHub 发布版本…";
        try
        {
            Version latest = await LatestRelease();
            if (!owner.IsLoaded) return;
            var installed = Version.Parse(DesktopInstall.VersionText);
            if (latest <= installed)
            {
                status.Text = latest == installed ? "当前已是最新版 v" + installed + "。" :
                    "GitHub 最新正式版为 v" + latest + "，本机版本较新，无需更新。";
                return;
            }
            status.Text = "发现新版本 v" + latest + "。";
            if (MessageBox.Show(owner, "当前版本 v" + installed + "，可更新到 v" + latest + "。安装完成后会重新打开设置。",
                "PromptX 更新", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.Yes) != MessageBoxResult.Yes) return;

            button.Content = "下载更新…";
            string name = "PromptX-Setup-" + latest + "-Windows-x64.exe";
            var url = Repository + "/releases/download/v" + latest + "/" + name;
            stage = "获取校验文件";
            status.Text = "正在获取 v" + latest + " 的校验文件…";
            string checksums;
            using (var checksumResponse = await Downloads.GetAsync(url + ".sha256"))
            {
                CheckResponse(checksumResponse);
                checksums = await checksumResponse.Content.ReadAsStringAsync();
            }
            var match = Regex.Match(checksums.Trim(), @"\A([0-9a-fA-F]{64})(?:[ \t]+\*?" + Regex.Escape(name) + @")?\z");
            if (!match.Success) throw new InvalidDataException("发布文件中的 SHA-256 校验值格式错误。");
            stage = "下载安装包";
            status.Text = "正在下载 v" + latest + "…";
            var cache = DesktopInstall.UpdateCache;
            Directory.CreateDirectory(cache);
            DesktopInstall.CleanUpdateCache();
            installer = Path.Combine(cache, Guid.NewGuid().ToString("N") + ".exe");
            using (var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(5)))
            using (var response = await Downloads.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, timeout.Token))
            {
                CheckResponse(response);
                using (var source = await response.Content.ReadAsStreamAsync())
                using (var file = new FileStream(installer, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true))
                    await source.CopyToAsync(file, 81920, timeout.Token);
            }
            stage = "验证安装包";
            if (!String.Equals(await Task.Run(() => Sha256(installer)), match.Groups[1].Value, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("安装包与发布的 SHA-256 校验值不一致，已中止更新。");
            if (!owner.IsLoaded) return;
            stage = "启动安装程序";
            status.Text = "校验通过，正在启动安装程序…";
            using (Process.Start(new ProcessStartInfo(installer) { Arguments = "--update", UseShellExecute = false }))
                started = true;
        }
        catch (Exception error)
        {
            status.Foreground = System.Windows.Media.Brushes.Firebrick;
            status.Text = stage + "失败。" + DescribeError(error);
        }
        finally
        {
            if (!started && installer != null) TryDelete(installer);
            button.Content = "检查更新";
            button.IsEnabled = true;
        }
    }

    private static void TryDelete(string path)
    {
        try { File.Delete(path); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    private static string Sha256(string path)
    {
        using (var file = File.OpenRead(path))
        using (var hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "");
    }
}
