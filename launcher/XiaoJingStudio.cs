using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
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
        private CoreWebView2Environment _wvEnv;
        private Form _overlayForm;
        private WebView2 _overlayWebView;
        private bool _overlayClickThrough;
        private double _overlayOpacity = 0.90;
        private bool _exiting;
        private bool _restartingBackend;
        private readonly string _restartSignalFile;
        private System.Windows.Forms.Timer _restartWatchTimer;

        private const int HOTKEY_ID_CLICKTHROUGH = 0x584A;
        private const uint MOD_ALT = 0x0001;
        private const uint VK_X = 0x58;
        private const int WM_HOTKEY = 0x0312;
        private const int GWL_EXSTYLE = -20;
        private const int WS_EX_LAYERED = 0x80000;
        private const int WS_EX_TRANSPARENT = 0x20;
        private const uint LWA_ALPHA = 0x2;

        [DllImport("user32.dll")] private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
        [DllImport("user32.dll")] private static extern bool UnregisterHotKey(IntPtr hWnd, int id);
        [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr hWnd, int nIndex);
        [DllImport("user32.dll")] private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
        [DllImport("user32.dll")] private static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);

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
            _restartSignalFile = Path.Combine(dataDir, "evolution", "restart-request.json");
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
            menu.Items.Add("置顶半透明伴侣浮窗", null, async (s, e) => await ToggleOverlayAsync());
            menu.Items.Add("切换浮窗鼠标穿透 (Alt+X)", null, (s, e) => SetOverlayClickThrough(!_overlayClickThrough));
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
                try { if (_restartWatchTimer != null) { _restartWatchTimer.Stop(); _restartWatchTimer.Dispose(); } } catch { }
                try { UnregisterHotKey(Handle, HOTKEY_ID_CLICKTHROUGH); } catch { }
                try { if (_overlayForm != null && !_overlayForm.IsDisposed) _overlayForm.Close(); } catch { }
                try { _tray.Visible = false; } catch { }
                StopServer();
                StopSnowLuma();
            };

            _restartWatchTimer = new System.Windows.Forms.Timer { Interval = 2000 };
            _restartWatchTimer.Tick += async (s, e) => await CheckRestartSignalAsync();

            Shown += async (s, e) =>
            {
                try { RegisterHotKey(Handle, HOTKEY_ID_CLICKTHROUGH, MOD_ALT, VK_X); } catch { }
                await BootAsync();
                try { if (!_exiting) _restartWatchTimer.Start(); } catch { }
            };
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
                _wvEnv = env;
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
                    else if (msg == "overlay-toggle") await ToggleOverlayAsync();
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

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID_CLICKTHROUGH)
            {
                SetOverlayClickThrough(!_overlayClickThrough);
                return;
            }
            base.WndProc(ref m);
        }

        private void ApplyOverlayAlpha(Form ov, double alpha)
        {
            _overlayOpacity = Math.Max(0.45, Math.Min(1.0, alpha));
            if (ov == null || ov.IsDisposed) return;
            try
            {
                int ex = GetWindowLong(ov.Handle, GWL_EXSTYLE) | WS_EX_LAYERED;
                if (_overlayClickThrough) ex |= WS_EX_TRANSPARENT;
                else ex &= ~WS_EX_TRANSPARENT;
                SetWindowLong(ov.Handle, GWL_EXSTYLE, ex);
                byte bAlpha = (byte)Math.Max(115, Math.Min(255, (int)Math.Round(_overlayOpacity * 255.0)));
                SetLayeredWindowAttributes(ov.Handle, 0, bAlpha, LWA_ALPHA);
            }
            catch { }
        }

        private void SetOverlayClickThrough(bool enable)
        {
            _overlayClickThrough = enable;
            if (_overlayForm == null || _overlayForm.IsDisposed) return;
            ApplyOverlayAlpha(_overlayForm, _overlayOpacity);
            try
            {
                _overlayForm.Text = enable ? "小鲸伴侣浮窗 [鼠标穿透 · Alt+X 切回]" : "小鲸伴侣浮窗 [Alt+X 鼠标穿透]";
                if (_overlayWebView != null && _overlayWebView.CoreWebView2 != null)
                {
                    _overlayWebView.CoreWebView2.PostWebMessageAsString(enable ? "clickthrough:1" : "clickthrough:0");
                }
            }
            catch { }
        }

        private async Task ToggleOverlayAsync()
        {
            if (_overlayForm != null && !_overlayForm.IsDisposed)
            {
                if (_overlayForm.Visible)
                {
                    SetOverlayClickThrough(false);
                    _overlayForm.Hide();
                    return;
                }
                var curWa = Screen.FromControl(this).WorkingArea;
                if (!_overlayForm.Bounds.IntersectsWith(curWa))
                {
                    _overlayForm.Location = new Point(Math.Max(curWa.Left + 20, curWa.Right - _overlayForm.Width - 28), Math.Max(curWa.Top + 20, curWa.Bottom - _overlayForm.Height - 28));
                }
                _overlayForm.Show();
                if (_overlayForm.WindowState == FormWindowState.Minimized) _overlayForm.WindowState = FormWindowState.Normal;
                _overlayForm.TopMost = true;
                ApplyOverlayAlpha(_overlayForm, _overlayOpacity);
                _overlayForm.BringToFront();
                _overlayForm.Activate();
                AppendLog("[OVERLAY] reshown at " + _overlayForm.Location);
                return;
            }
            if (_wvEnv == null) { AppendLog("[OVERLAY] skip: _wvEnv is null"); return; }
            var wa = Screen.FromControl(this).WorkingArea;
            var ov = new Form
            {
                Text = "小鲸伴侣浮窗 [Alt+X 鼠标穿透]",
                Icon = Icon,
                Width = 410,
                Height = 540,
                MinimumSize = new Size(340, 380),
                TopMost = true,
                Opacity = 1.0,
                ShowInTaskbar = true,
                FormBorderStyle = FormBorderStyle.Sizable,
                StartPosition = FormStartPosition.Manual,
                BackColor = Color.FromArgb(11, 19, 32)
            };
            ov.Location = new Point(Math.Max(wa.Left + 20, wa.Right - ov.Width - 28), Math.Max(wa.Top + 20, wa.Bottom - ov.Height - 28));
            var wv = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(11, 19, 32) };
            ov.Controls.Add(wv);
            ov.FormClosing += (s, e) =>
            {
                if (!_exiting) { e.Cancel = true; SetOverlayClickThrough(false); ov.Hide(); }
            };
            _overlayForm = ov;
            _overlayWebView = wv;
            ov.Show();
            ov.TopMost = true;
            ov.BringToFront();
            ov.Activate();
            AppendLog("[OVERLAY] created at " + ov.Location + " wa=" + wa);
            try
            {
                await wv.EnsureCoreWebView2Async(_wvEnv);
                wv.CoreWebView2.Settings.IsStatusBarEnabled = false;
                wv.CoreWebView2.NavigationCompleted += (s, e) =>
                {
                    ApplyOverlayAlpha(ov, _overlayOpacity);
                };
                wv.CoreWebView2.WebMessageReceived += (s, e) =>
                {
                    Uri srcUri;
                    if (!Uri.TryCreate(e.Source, UriKind.Absolute, out srcUri) || srcUri.Host != "127.0.0.1" || srcUri.Port != _port) return;
                    string msg = "";
                    try { msg = e.TryGetWebMessageAsString(); } catch { }
                    if (msg.StartsWith("overlay-opacity:"))
                    {
                        double val;
                        if (double.TryParse(msg.Substring("overlay-opacity:".Length), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out val))
                        {
                            ApplyOverlayAlpha(ov, val);
                        }
                    }
                    else if (msg == "overlay-clickthrough:toggle")
                    {
                        SetOverlayClickThrough(!_overlayClickThrough);
                    }
                };
                wv.CoreWebView2.Navigate(_baseUrl + "overlay.html");
            }
            catch (Exception ex)
            {
                AppendLog("[OVERLAY_ERR] " + ex.Message);
            }
        }

        private async Task CheckRestartSignalAsync()
        {
            if (_exiting || _restartingBackend) return;
            if (!File.Exists(_restartSignalFile)) return;
            string raw = "";
            try
            {
                raw = File.ReadAllText(_restartSignalFile, Encoding.UTF8);
                File.Delete(_restartSignalFile);
            }
            catch { return; }
            var snapMatch = Regex.Match(raw, "\"snapshotId\"\\s*:\\s*\"(snap-[a-f0-9-]+)\"", RegexOptions.IgnoreCase);
            var reasonMatch = Regex.Match(raw, "\"reason\"\\s*:\\s*\"([^\"]*)\"", RegexOptions.IgnoreCase);
            string snapshotId = snapMatch.Success ? snapMatch.Groups[1].Value : "";
            string reason = reasonMatch.Success ? reasonMatch.Groups[1].Value : "self_heal";
            await RestartBackendWithWatchdogAsync(snapshotId, reason);
        }

        private bool RunRollbackScript(string snapshotId)
        {
            if (string.IsNullOrWhiteSpace(snapshotId)) return false;
            string node = FindNodeExe();
            string script = Path.Combine(_appDir, "src", "self-heal-rollback.mjs");
            if (string.IsNullOrEmpty(node) || !File.Exists(script)) return false;
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = node,
                    Arguments = "\"" + script + "\" \"" + snapshotId + "\" \"" + Path.Combine(_appDir, "data") + "\"",
                    WorkingDirectory = _appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                using (var p = Process.Start(psi))
                {
                    if (p == null) return false;
                    string stdout = p.StandardOutput.ReadToEnd();
                    string stderr = p.StandardError.ReadToEnd();
                    p.WaitForExit(15000);
                    AppendLog("[SelfHeal.Rollback] exit=" + p.ExitCode + " " + (stdout + " " + stderr).Trim());
                    return p.ExitCode == 0;
                }
            }
            catch (Exception ex)
            {
                AppendLog("[SelfHeal.Rollback_ERR] " + ex.Message);
                return false;
            }
        }

        private bool StopForRestart()
        {
            // Only the child we started belongs to this launcher. An existing
            // listener is fine on initial attach, but cannot prove a restart.
            StopServer();
            if (!IsPortOpen(_port)) return true;
            AppendLog("[Restart] Port " + _port + " remains occupied. Restart skipped, loaded version unchanged.");
            return false;
        }

        private async Task RestartBackendWithWatchdogAsync(string snapshotId, string reason)
        {
            if (_restartingBackend) return;
            _restartingBackend = true;
            try
            {
                AppendLog("[SelfHeal] Auto-restart triggered: reason=" + reason + " snapshotId=" + snapshotId);
                if (!StopForRestart()) return;
                bool ok = await Task.Run(() => EnsureServerRunning(true, false));
                if (!ok && !string.IsNullOrWhiteSpace(snapshotId))
                {
                    AppendLog("[SelfHeal] New backend failed health check; invoking watchdog rollback for " + snapshotId);
                    if (!StopForRestart()) return;
                    bool rolled = await Task.Run(() => RunRollbackScript(snapshotId));
                    if (rolled) ok = await Task.Run(() => EnsureServerRunning(true, false));
                    AppendLog("[SelfHeal] Watchdog recovery result: rolled=" + rolled + " alive=" + ok);
                }
                else
                {
                    AppendLog("[SelfHeal] Auto-restart completed: alive=" + ok);
                }
                if (ok && _webView.CoreWebView2 != null) _webView.CoreWebView2.Navigate(_baseUrl);
            }
            finally
            {
                _restartingBackend = false;
            }
        }

        private async Task RestartBackendAsync()
        {
            if (_restartingBackend) return;
            _restartingBackend = true;
            try
            {
                if (!StopForRestart())
                {
                    MessageBox.Show("本地服务端口仍由其他进程占用，未执行重启。请在原启动位置重启服务。", "小鲸独立舱", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                _splash.Text = "正在重启小鲸本地服务…";
                _splash.Visible = true;
                _webView.Visible = false;
                bool ok = await Task.Run(() => EnsureServerRunning(false, false));
                if (ok && _webView.CoreWebView2 != null) _webView.CoreWebView2.Navigate(_baseUrl);
                else _splash.Text = "本地服务未重启，请查看启动日志。";
            }
            finally
            {
                _restartingBackend = false;
            }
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

        private bool EnsureServerRunning(bool silent = false, bool allowAttach = true)
        {
            if (IsServerAlive()) return allowAttach;
            string node = FindNodeExe();
            if (string.IsNullOrEmpty(node))
            {
                if (!silent) MessageBox.Show("未找到 Node.js（≥ 22.13）。请先安装 Node.js 24+ (https://nodejs.org) 并确认 PATH 中包含 node.exe。", "小鲸独立舱", MessageBoxButtons.OK, MessageBoxIcon.Error);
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
                if (_serverProc.HasExited) break;
                if (IsServerAlive() && !_serverProc.HasExited) return true;
                Thread.Sleep(200);
            }
            if (!silent) MessageBox.Show("本地服务启动超时，请查看日志：\n" + _logFile, "小鲸独立舱", MessageBoxButtons.OK, MessageBoxIcon.Warning);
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
                string slTmp = Path.Combine(_appDir, "data", "tmp", "snowluma");
                Directory.CreateDirectory(logsDir);
                Directory.CreateDirectory(slTmp);
                string slLog = Path.Combine(logsDir, "snowluma-managed.log");
                AppendLog("[SnowLuma] Starting integrated SnowLuma (file-redirected): " + node + " " + entry);

                // 直接由系统句柄重定向到日志文件，避免父进程内存管道在强杀启动器后写满阻塞导致 SnowLuma 假死
                var psi = new ProcessStartInfo
                {
                    FileName = "cmd.exe",
                    Arguments = "/c \"\"" + node + "\" index.mjs >> \"" + slLog + "\" 2>&1\"",
                    WorkingDirectory = slDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = false,
                    RedirectStandardError = false
                };
                psi.EnvironmentVariables["TEMP"] = slTmp;
                psi.EnvironmentVariables["TMP"] = slTmp;
                _snowlumaProc = new Process { StartInfo = psi };
                _snowlumaProc.Start();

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
            try
            {
                if (_snowlumaProc != null && !_snowlumaProc.HasExited)
                {
                    try
                    {
                        var tk = Process.Start(new ProcessStartInfo
                        {
                            FileName = "taskkill.exe",
                            Arguments = "/T /F /PID " + _snowlumaProc.Id,
                            UseShellExecute = false,
                            CreateNoWindow = true
                        });
                        if (tk != null) tk.WaitForExit(3000);
                    }
                    catch { }
                    if (!_snowlumaProc.HasExited) { _snowlumaProc.Kill(); _snowlumaProc.WaitForExit(2000); }
                }
            }
            catch { }
            _snowlumaProc = null;
        }

        private void StopServer()
        {
            try { if (_serverProc != null && !_serverProc.HasExited) { _serverProc.Kill(); _serverProc.WaitForExit(3000); } } catch { }
            _serverProc = null;
        }
    }
}
