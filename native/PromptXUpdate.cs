using System;
using System.Diagnostics;
using System.IO;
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
            throw new InvalidDataException("Unexpected release URL.");
        return version;
    }

    public static async Task Check(Window owner, Button button)
    {
        string installer = null;
        bool started = false;
        button.IsEnabled = false;
        button.Content = "正在检查…";
        try
        {
            Version latest;
            using (var response = await Http.GetAsync(Repository + "/releases/latest", HttpCompletionOption.ResponseHeadersRead))
            {
                if ((int)response.StatusCode < 300 || (int)response.StatusCode >= 400 || response.Headers.Location == null)
                    throw new InvalidDataException("Release redirect unavailable.");
                latest = ParseRelease(new Uri(new Uri(Repository), response.Headers.Location));
            }
            var installed = typeof(PromptXUpdate).Assembly.GetName().Version;
            if (latest <= new Version(installed.Major, installed.Minor, installed.Build))
            {
                MessageBox.Show(owner, "当前已是最新版 v" + installed.ToString(3) + "。", "PromptX 更新", MessageBoxButton.OK, MessageBoxImage.Information);
                return;
            }
            if (MessageBox.Show(owner, "发现新版本 v" + latest + "。下载后会关闭并重新打开 PromptX 设置。现在更新吗？",
                "PromptX 更新", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.Yes) != MessageBoxResult.Yes) return;

            button.Content = "下载更新…";
            string name = "PromptX-Setup-" + latest + "-Windows-x64.exe";
            var url = Repository + "/releases/download/v" + latest + "/" + name;
            string checksums = await Downloads.GetStringAsync(url + ".sha256");
            var match = Regex.Match(checksums.Trim(), @"\A([0-9a-fA-F]{64})(?:[ \t]+\*?" + Regex.Escape(name) + @")?\z");
            if (!match.Success) throw new InvalidDataException("Update checksum is missing.");
            var cache = Path.Combine(Path.GetTempPath(), "PromptX-Updates");
            Directory.CreateDirectory(cache);
            foreach (var previous in Directory.EnumerateFiles(cache, "*.exe"))
            {
                Guid id;
                if (Guid.TryParseExact(Path.GetFileNameWithoutExtension(previous), "N", out id) &&
                    File.GetLastWriteTimeUtc(previous) < DateTime.UtcNow.AddDays(-1))
                    TryDelete(previous);
            }
            installer = Path.Combine(cache, Guid.NewGuid().ToString("N") + ".exe");
            using (var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(5)))
            using (var response = await Downloads.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, timeout.Token))
            {
                response.EnsureSuccessStatusCode();
                using (var source = await response.Content.ReadAsStreamAsync())
                using (var file = new FileStream(installer, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true))
                    await source.CopyToAsync(file, 81920, timeout.Token);
            }
            if (!String.Equals(await Task.Run(() => Sha256(installer)), match.Groups[1].Value, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Update checksum does not match.");
            using (Process.Start(new ProcessStartInfo(installer) { Arguments = "--update", UseShellExecute = false }))
                started = true;
        }
        catch (Exception)
        {
            if (owner.IsLoaded)
                MessageBox.Show(owner, "更新未完成。请检查 GitHub 是否可访问，再点击「检查更新」重试。",
                    "PromptX 更新", MessageBoxButton.OK, MessageBoxImage.Warning);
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
