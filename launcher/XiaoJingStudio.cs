using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace XiaoJingStudio
{
    static class Program
    {
        private const string ShowEventName = "Local\\XiaoJingStudio_ShowWindow_3210";

        [STAThread]
        static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool createdNew;
            using (var mutex = new Mutex(true, "Local\\XiaoJingStudio_NativeApp_3210", out createdNew))
            {
                if (!createdNew)
                {
                    try { using (var ev = EventWaitHandle.OpenExisting(ShowEventName)) ev.Set(); } catch { }
                    return;
                }
                using (var showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ShowEventName))
                {
                    Application.Run(new StudioForm(showEvent));
                }
            }
        }
    }

    sealed class StudioForm : Form
    {
        private readonly int _port;
        private readonly string _baseUrl;
        private readonly string _appDir;
        private readonly string _logFile;
        private readonly EventWaitHandle _showEvent;
        private readonly WebView2 _webView;
        private readonly Label _splash;
        private readonly NotifyIcon _tray;
        private Process _serverProc;
        private Process _snowlumaProc;
        private bool _exiting;

        private static string ResolveAppDir()
        {
            string exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location) ?? AppDomain.CurrentDomain.BaseDirectory;
            if (File.Exists(Path.Combine(exeDir, "src", "server.mjs"))) return exeDir;
            string envDir = Environment.GetEnvironmentVariable("XIAOJING_APP_DIR");
            if (!string.IsNullOrWhiteSpace(envDir) && File.Exists(Path.Combine(envDir, "src", "server.mjs"))) return envDir;
            string fallback = @"F:\鱼\xiaojing-client";
            if (File.Exists(Path.Combine(fallback, "src", "server.mjs"))) return fallback;
            return exeDir;
        }

        private static int ResolveConfiguredPort(string dataDir)
        {
            int p;
            try
            {
                string cfgPath = Path.Combine(dataDir, "config.json");
                if (File.Exists(cfgPath))
                {
                    string raw = File.ReadAllText(cfgPath, Encoding.UTF8);
                    var m = Regex.Match(raw, "\"server\"\\s*:\\s*\\{[\\s\\S]*?\"port\"\\s*:\\s*(\\d+)", RegexOptions.IgnoreCase);
                    if (m.Success && int.TryParse(m.Groups[1].Value, out p) && p > 0 && p <= 65535) return p;
                }
            }
            catch { }
            if (int.TryParse(Environment.GetEnvironmentVariable("XIAOJING_PORT"), out p) && p > 0 && p <= 65535) return p;
            return 3210;
        }

        public StudioForm(EventWaitHandle showEvent)
        {
            _showEvent = showEvent;
            _appDir = ResolveAppDir();
            string dataDir = Path.Combine(_appDir, "data");
            Directory.CreateDirectory(dataDir);
            _logFile = Path.Combine(dataDir, "launcher.log");
            _port = ResolveConfiguredPort(dataDir);
            _baseUrl = "http://127.0.0.1:" + _port + "/";

            Icon appIcon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location) ?? SystemIcons.Application;
            Text = "小鲸独立舱 · XiaoJing Studio";
            Icon = appIcon;
            Width = 1320;
            Height = 860;
            MinimumSize = new Size(920, 620);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(11, 19, 32);

            _splash = new Label
            {
                Text = "正在唤醒小鲸独立舱…",
                ForeColor = Color.FromArgb(125, 211, 252),
                BackColor = Color.FromArgb(11, 19, 32),
                Font = new Font("Microsoft YaHei UI", 14f, FontStyle.Bold),
                TextAlign = ContentAlignment.MiddleCenter,
                Dock = DockStyle.Fill
            };

            _webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(11, 19, 32),
                Visible = false
            };

            Controls.Add(_webView);
            Controls.Add(_splash);

            var menu = new ContextMenuStrip();
            menu.Items.Add("显示小鲸独立舱", null, (s, e) => RestoreWindow());
            menu.Items.Add("刷新界面", null, (s, e) => { try { if (_webView.CoreWebView2 != null) _webView.CoreWebView2.Reload(); } catch { } });
            menu.Items.Add("重启本地服务", null, async (s, e) => await RestartBackendAsync());
            menu.Items.Add("重启 QQ 协议端 (SnowLuma)", null, async (s, e) => await Task.Run(() => { StopSnowLuma(); EnsureSnowLumaRunning(); }));
            menu.Items.Add("查看启动日志", null, (s, e) => { try { Process.Start(new ProcessStartInfo { FileName = _logFile, UseShellExecute = true }); } catch { } });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出并停止服务", null, (s, e) => QuitApp());

            _tray = new NotifyIcon { Icon = appIcon, Text = "小鲸独立舱 (原生桌面版)", ContextMenuStrip = menu, Visible = true };
            _tray.DoubleClick += (s, e) => RestoreWindow();

            FormClosing += (s, e) =>
            {
                _exiting = true;
                try { _tray.Visible = false; } catch { }
                StopServer();
                StopSnowLuma();
            };

            Shown += async (s, e) => await BootAsync();
            StartShowListener();
        }

        private void StartShowListener()
        {
            var t = new Thread(() =>
            {
                while (!_exiting)
                {
                    if (_showEvent.WaitOne(500) && !_exiting)
                    {
                        try { BeginInvoke(new Action(RestoreWindow)); } catch { }
                    }
                }
            }) { IsBackground = true };
            t.Start();
        }

        private void RestoreWindow()
        {
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
        }

        private void QuitApp()
        {
            _exiting = true;
            _tray.Visible = false;
            StopServer();
            StopSnowLuma();
            Application.Exit();
        }

        private string PickWritableWv2Dir()
        {
            string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string[] candidates = {
                Path.Combine(profile, "AppData", "LocalLow", "XiaoJingStudio", "wv2-data"),
                Path.Combine(_appDir, "data", "wv2-data"),
                Path.Combine(Path.GetTempPath(), "XiaoJingStudio-wv2")
            };
            foreach (var dir in candidates)
            {
                try
                {
                    Directory.CreateDirectory(dir);
                    string probe = Path.Combine(dir, ".write-probe");
                    File.WriteAllText(probe, "ok");
                    try { File.Delete(probe); } catch { }
                    return dir;
                }
                catch { }
            }
            return Path.Combine(_appDir, "data", "wv2-data");
        }

        private async Task BootAsync()
        {
            try
            {
                _splash.Text = "正在启动小鲸独立舱本地服务…";
                bool ok = await Task.Run(() =>
                {
                    EnsureSnowLumaRunning();
                    return EnsureServerRunning();
                });
                if (!ok) { QuitApp(); return; }

                string wvDir = PickWritableWv2Dir();
                AppendLog("[WV2] userDataFolder=" + wvDir);
                var env = await CoreWebView2Environment.CreateAsync(null, wvDir, new CoreWebView2EnvironmentOptions("--no-proxy-server"));
                await _webView.EnsureCoreWebView2Async(env);
                _webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;
                _webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
                _webView.CoreWebView2.NewWindowRequested += (s, e) =>
                {
                    e.Handled = true;
                    try { Process.Start(new ProcessStartInfo { FileName = e.Uri, UseShellExecute = true }); } catch { }
                };
                _webView.CoreWebView2.WebMessageReceived += async (s, e) =>
                {
                    Uri srcUri;
                    if (!Uri.TryCreate(e.Source, UriKind.Absolute, out srcUri) || srcUri.Host != "127.0.0.1" || srcUri.Port != _port) return;
                    string msg = "";
                    try { msg = e.TryGetWebMessageAsString(); } catch { }
                    if (msg == "restart-server") await RestartBackendAsync();
                };
                _webView.CoreWebView2.NavigationCompleted += (s, e) =>
                {
                    _webView.Visible = true;
                    _splash.Visible = false;
                };
                _webView.CoreWebView2.Navigate(_baseUrl);
            }
            catch (Exception ex)
            {
                AppendLog("[BOOT_ERR] " + ex);
                MessageBox.Show("初始化原生窗口失败：" + ex.Message, "小鲸独立舱", MessageBoxButtons.OK, MessageBoxIcon.Error);
                QuitApp();
            }
        }

        private async Task RestartBackendAsync()
        {
            _splash.Text = "正在重启小鲸本地服务…";
            _splash.Visible = true;
            _webView.Visible = false;
            StopServer();
            bool ok = await Task.Run(() => EnsureServerRunning());
            if (ok && _webView.CoreWebView2 != null) _webView.CoreWebView2.Navigate(_baseUrl);
        }

        private static string FindNodeExe()
        {
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] candidates = { @"F:\SnowLuma\node.exe", @"C:\Program Files\nodejs\node.exe", Path.Combine(localApp, @"Programs\nodejs\node.exe") };
            foreach (var c in candidates) if (File.Exists(c)) return c;
            foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try { var p = Path.Combine(dir.Trim(), "node.exe"); if (File.Exists(p)) return p; } catch { }
            }
            return null;
        }

        private bool IsServerAlive()
        {
            try
            {
                using (var tcp = new TcpClient())
                {
                    var ar = tcp.BeginConnect("127.0.0.1", _port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(300)) return false;
                    tcp.EndConnect(ar);
                }
                var req = (HttpWebRequest)WebRequest.Create(_baseUrl + "api/health");
                req.Proxy = null;
                req.Timeout = 1200;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    if ((int)resp.StatusCode != 200) return false;
                    using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        string body = sr.ReadToEnd();
                        return body.IndexOf("xiaojing-studio", StringComparison.OrdinalIgnoreCase) >= 0;
                    }
                }
            }
            catch { return false; }
        }

        private bool EnsureServerRunning()
        {
            if (IsServerAlive()) return true;
            string node = FindNodeExe();
            if (string.IsNullOrEmpty(node))
            {
                MessageBox.Show("未找到 Node.js（≥ 22.13）。请先安装 Node.js 24+ (https://nodejs.org) 并确认 PATH 中包含 node.exe。", "小鲸独立舱", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }
            string entry = Path.Combine(_appDir, "src", "server.mjs");
            File.WriteAllText(_logFile, "[" + DateTime.Now.ToString("s") + "] Starting " + node + " " + entry + Environment.NewLine, Encoding.UTF8);
            var psi = new ProcessStartInfo
            {
                FileName = node,
                Arguments = "\"" + entry + "\"",
                WorkingDirectory = _appDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            _serverProc = new Process { StartInfo = psi };
            _serverProc.OutputDataReceived += (s, e) => { if (e.Data != null) AppendLog(e.Data); };
            _serverProc.ErrorDataReceived += (s, e) => { if (e.Data != null) AppendLog("[ERR] " + e.Data); };
            _serverProc.Start();
            _serverProc.BeginOutputReadLine();
            _serverProc.BeginErrorReadLine();

            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < 15000)
            {
                if (IsServerAlive()) return true;
                if (_serverProc.HasExited) break;
                Thread.Sleep(200);
            }
            MessageBox.Show("本地服务启动超时，请查看日志：\n" + _logFile, "小鲸独立舱", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return false;
        }

        private void AppendLog(string line) { try { File.AppendAllText(_logFile, line + Environment.NewLine, Encoding.UTF8); } catch { } }

        private static bool IsPortOpen(int port)
        {
            try
            {
                using (var tcp = new TcpClient())
                {
                    var ar = tcp.BeginConnect("127.0.0.1", port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(250)) return false;
                    tcp.EndConnect(ar);
                    return true;
                }
            }
            catch { return false; }
        }

        private void EnsureSnowLumaRunning()
        {
            try
            {
                if (IsPortOpen(3000) || IsPortOpen(3001))
                {
                    AppendLog("[SnowLuma] Already listening on 3000/3001, reusing.");
                    return;
                }
                string slDir = @"F:\SnowLuma";
                string entry = Path.Combine(slDir, "index.mjs");
                if (!File.Exists(entry)) return;
                string node = File.Exists(Path.Combine(slDir, "node.exe")) ? Path.Combine(slDir, "node.exe") : FindNodeExe();
                if (string.IsNullOrEmpty(node)) return;

                string logsDir = Path.Combine(_appDir, "data", "logs");
                Directory.CreateDirectory(logsDir);
                string slLog = Path.Combine(logsDir, "snowluma-managed.log");
                AppendLog("[SnowLuma] Starting integrated SnowLuma: " + node + " " + entry);

                var psi = new ProcessStartInfo
                {
                    FileName = node,
                    Arguments = "index.mjs",
                    WorkingDirectory = slDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                _snowlumaProc = new Process { StartInfo = psi };
                _snowlumaProc.OutputDataReceived += (s, e) => { if (e.Data != null) try { File.AppendAllText(slLog, e.Data + Environment.NewLine, Encoding.UTF8); } catch { } };
                _snowlumaProc.ErrorDataReceived += (s, e) => { if (e.Data != null) try { File.AppendAllText(slLog, "[ERR] " + e.Data + Environment.NewLine, Encoding.UTF8); } catch { } };
                _snowlumaProc.Start();
                _snowlumaProc.BeginOutputReadLine();
                _snowlumaProc.BeginErrorReadLine();

                var sw = Stopwatch.StartNew();
                while (sw.ElapsedMilliseconds < 8000)
                {
                    if (IsPortOpen(3000) || IsPortOpen(3001)) { AppendLog("[SnowLuma] Ready on 3000/3001."); return; }
                    if (_snowlumaProc.HasExited) break;
                    Thread.Sleep(250);
                }
                AppendLog("[SnowLuma] Process launched, still initializing.");
            }
            catch (Exception ex) { AppendLog("[SnowLuma_ERR] " + ex.Message); }
        }

        private void StopSnowLuma()
        {
            try { if (_snowlumaProc != null && !_snowlumaProc.HasExited) { _snowlumaProc.Kill(); _snowlumaProc.WaitForExit(3000); } } catch { }
            _snowlumaProc = null;
        }

        private void StopServer()
        {
            try { if (_serverProc != null && !_serverProc.HasExited) { _serverProc.Kill(); _serverProc.WaitForExit(3000); } } catch { }
            _serverProc = null;
        }
    }
}
