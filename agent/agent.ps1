#Requires -Version 5.1
<#
  Tether agent (PowerShell, no installs, no admin needed)
  Connects out to the Cloudflare Worker and, while a panel is open, sends:
    - CPU / RAM / GPU / network / disks / uptime and the process list
    - now playing, volume, mute and mic mute
    - the PC's clipboard text when it changes
  It always forwards Windows toast notifications, and on request it runs the launch actions below,
  ends processes, controls media and volume, sets the clipboard and runs power actions (lock / sleep / restart / shut down).

  Run from the web:     irm <link to the raw file> | iex
  Run a local copy:     powershell -ExecutionPolicy Bypass -File .\agent.ps1
  Stop: Ctrl+C

  Settings: the first run asks for the owner email and shows the settings menu. Every later run
  shows the saved settings for 5 seconds: press S to change them (email, power controls, clipboard
  sync) or Enter to start now; with no key it starts by itself. Saved in
  %LOCALAPPDATA%\Tether\config.json, next to the log.
  Only the owner email, logged in through Cloudflare Access, sees and controls this PC.

  Optional parameters for scripts and shortcuts (the menu covers the same things):
    -Reset              ask for the owner email again
    -Power on|off       allow lock / sleep / restart / shut down from the panel (on by default)

  "Now playing" needs Windows PowerShell 5.1 (the blue one). In PowerShell 7 the media buttons still
  work through media keys, but the title and artist can't be read.
#>
# No validation attributes here: with "irm | iex" this line runs as plain variable declarations, and an
# attribute like ValidateSet would reject the empty default. -Power is checked inside instead.
param([switch]$Reset, [string]$Power)

& {
# ======================= SETTINGS =======================
$Server        = "wss://tether.bunnxr.com/ws/agent"
$PcName        = $env:COMPUTERNAME
$StatsInterval = 3      # seconds, only while a panel is open
$MediaInterval = 0.3    # seconds, only while a panel is open (fast song-change detection)
$NotifInterval = 0.8    # fallback poll in seconds; file-time change triggers immediately
$Notifications = $true
$ShutdownDelay = 30     # seconds before a restart / shut down, so it can still be cancelled

# open = app / folder / file / URL / ms-settings: URI (Start-Process)
# run + args = exact program and arguments
$DefaultActions = @(
    @{ id = "explorer";  label = "Explorer";   open = "explorer.exe" }
    @{ id = "browser";   label = "Browser";    browser = $true }
    @{ id = "calc";      label = "Calculator"; open = "calc.exe" }
    @{ id = "notepad";   label = "Notepad";    open = "notepad.exe" }
    @{ id = "downloads"; label = "Downloads";  open = "$env:USERPROFILE\Downloads" }
    @{ id = "settings";  label = "Settings";   open = "ms-settings:" }
)
$PresetCatalog = @{
    explorer   = @{ id = "explorer";   label = "Explorer";    open = "explorer.exe" }
    browser    = @{ id = "browser";    label = "Browser";     browser = $true }
    chrome     = @{ id = "chrome";     label = "Chrome";      app = "chrome" }
    edge       = @{ id = "edge";       label = "Edge";        app = "edge" }
    discord    = @{ id = "discord";    label = "Discord";     app = "discord" }
    teams      = @{ id = "teams";      label = "Teams";       app = "teams" }
    outlook    = @{ id = "outlook";    label = "Outlook";     app = "outlook" }
    gmail      = @{ id = "gmail";      label = "Gmail";       url = "https://mail.google.com" }
    screenshot = @{ id = "screenshot"; label = "Screenshot";  hotkey = "winshifts" }
    tray       = @{ id = "tray";       label = "Hide / Tray"; tray = $true }
    calc       = @{ id = "calc";       label = "Calculator";  open = "calc.exe" }
    notepad    = @{ id = "notepad";    label = "Notepad";     open = "notepad.exe" }
    downloads  = @{ id = "downloads";  label = "Downloads";   open = "$env:USERPROFILE\Downloads" }
    settings   = @{ id = "settings";   label = "Settings";    open = "ms-settings:" }
}
$script:Actions = @($DefaultActions)
# ========================================================

$ErrorActionPreference = "Stop"

$Dir = Join-Path $env:LOCALAPPDATA "Tether"
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$LogFile    = Join-Path $Dir "agent.log"
$ConfigFile = Join-Path $Dir "config.json"
$IcoFile    = Join-Path $Dir "tether.ico"
$HookCfgFile = Join-Path $Dir "hook.json"
$HookScript  = Join-Path $Dir "tether-hook.ps1"
$ShellTitle = "tether by bunnxr"

trap {
    $msg = $_.Exception.Message
    $pos = if ($_.InvocationInfo) { ($_.InvocationInfo.PositionMessage -replace '\r?\n', ' ') } else { "" }
    $line = "{0} FATAL: {1} {2}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg, $pos
    try { Add-Content -Path $LogFile -Value $line -Encoding UTF8 } catch {}
    Write-Host $line -ForegroundColor Red
    try { if (-not [Console]::IsInputRedirected) { Write-Host "Press Enter to exit..." -ForegroundColor Yellow; $null = Read-Host } } catch {}
    break
}

# ---------------- native core (single compiled & cached DLL) ----------------
$script:ShellReady = $false
$script:ShellVt    = $false
$CoreReady         = $false
$CoreCs = @"
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using Microsoft.Win32;

namespace __NS__ {
    public static class ShellIcon {
        [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
        [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int nStdHandle);
        [DllImport("kernel32.dll")] static extern bool GetConsoleMode(IntPtr h, out uint m);
        [DllImport("kernel32.dll")] static extern bool SetConsoleMode(IntPtr h, uint m);
        [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Auto)] static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr hIcon);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll")] static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 pe);
        [DllImport("kernel32.dll")] static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 pe);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        delegate bool EnumProc(IntPtr h, IntPtr l);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        struct PROCESSENTRY32 {
            public uint dwSize, cntUsage, th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID, cntThreads, th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
        }

        static IntPtr _hSmall = IntPtr.Zero, _hBig = IntPtr.Zero;

        public static bool EnableVt() {
            try {
                IntPtr h = GetStdHandle(-11);
                uint m;
                if (h == IntPtr.Zero || !GetConsoleMode(h, out m)) return false;
                return SetConsoleMode(h, m | 0x0004u);
            } catch { return false; }
        }

        public static Bitmap RenderFavicon(int size) {
            var bmp = new Bitmap(size, size);
            using (var g = Graphics.FromImage(bmp)) {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.FromArgb(255, 5, 6, 9));
                float s = size / 35f;
                float ox = -2.5f, oy = -2.0f;
                Func<float, float, PointF> P = (x, y) => new PointF((x + ox) * s, (y + oy) * s);
                using (var pen = new Pen(Color.FromArgb(255, 129, 145, 221), Math.Max(1.35f, 3.4f * s))) {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    using (var p1 = new GraphicsPath()) {
                        p1.AddBezier(P(15, 24), P(9, 14), P(11, 3), P(16, 4));
                        p1.AddBezier(P(16, 4), P(20, 5), P(19, 15), P(19, 24));
                        g.DrawPath(pen, p1);
                    }
                    using (var p2 = new GraphicsPath()) {
                        p2.AddBezier(P(25, 24), P(31, 14), P(29, 3), P(24, 4));
                        p2.AddBezier(P(24, 4), P(20, 5), P(21, 15), P(21, 24));
                        g.DrawPath(pen, p2);
                    }
                    float x = (9f + ox) * s, y = (24f + oy) * s, w = 22f * s, d = 11f * s;
                    using (var r = new GraphicsPath()) {
                        r.AddArc(x, y, d, d, 90, 180);
                        r.AddArc(x + w - d, y, d, d, 270, 180);
                        r.CloseFigure();
                        g.DrawPath(pen, r);
                    }
                }
            }
            return bmp;
        }

        public static void SaveIco(string path, int size) {
            using (var bmp = RenderFavicon(size))
            using (var ms = new MemoryStream()) {
                bmp.Save(ms, System.Drawing.Imaging.ImageFormat.Png);
                byte[] png = ms.ToArray();
                using (var fs = File.Create(path))
                using (var bw = new BinaryWriter(fs)) {
                    bw.Write((ushort)0); bw.Write((ushort)1); bw.Write((ushort)1);
                    bw.Write((byte)(size >= 256 ? 0 : size));
                    bw.Write((byte)(size >= 256 ? 0 : size));
                    bw.Write((byte)0); bw.Write((byte)0);
                    bw.Write((ushort)1); bw.Write((ushort)32);
                    bw.Write((uint)png.Length);
                    bw.Write((uint)22);
                    bw.Write(png);
                }
            }
        }

        static List<IntPtr> TargetWindows(bool findWt) {
            var targets = new List<IntPtr>();
            IntPtr cw = GetConsoleWindow();
            if (cw != IntPtr.Zero) targets.Add(cw);
            if (!findWt) return targets;
            try {
                var parents = new Dictionary<uint, uint>();
                var names = new Dictionary<uint, string>();
                IntPtr snap = CreateToolhelp32Snapshot(2, 0);
                if (snap != IntPtr.Zero && snap != new IntPtr(-1)) {
                    try {
                        var pe = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
                        if (Process32First(snap, ref pe)) {
                            do {
                                parents[pe.th32ProcessID] = pe.th32ParentProcessID;
                                names[pe.th32ProcessID] = pe.szExeFile ?? "";
                            } while (Process32Next(snap, ref pe));
                        }
                    } finally { CloseHandle(snap); }
                }
                uint cur = (uint)Process.GetCurrentProcess().Id, wtPid = 0;
                for (int i = 0; i < 8 && parents.ContainsKey(cur); i++) {
                    uint p = parents[cur];
                    string nm;
                    if (names.TryGetValue(p, out nm) && nm.Equals("WindowsTerminal.exe", StringComparison.OrdinalIgnoreCase)) { wtPid = p; break; }
                    cur = p;
                }
                if (wtPid != 0) {
                    EnumWindows((h, l) => {
                        uint pid; GetWindowThreadProcessId(h, out pid);
                        if (pid == wtPid) {
                            var sb = new StringBuilder(64);
                            GetClassName(h, sb, 64);
                            if (sb.ToString() == "CASCADIA_HOSTING_WINDOW_CLASS") targets.Add(h);
                        }
                        return true;
                    }, IntPtr.Zero);
                }
            } catch {}
            return targets;
        }

        public static void ApplyIcon(bool findWt) {
            try {
                if (_hSmall == IntPtr.Zero) _hSmall = RenderFavicon(16).GetHicon();
                if (_hBig == IntPtr.Zero) _hBig = RenderFavicon(48).GetHicon();
                foreach (var h in TargetWindows(findWt)) {
                    SendMessage(h, 0x0080, IntPtr.Zero, _hSmall);
                    SendMessage(h, 0x0080, new IntPtr(1), _hBig);
                }
            } catch {}
        }

        static IntPtr _hostHwnd = IntPtr.Zero;
        static System.Windows.Forms.NotifyIcon _trayIcon;
        static System.Windows.Forms.ApplicationContext _trayCtx;
        static System.Windows.Forms.Control _trayMarshal;
        static Thread _trayThread;
        static readonly object _trayLock = new object();
        static string _trayDir = "";
        public static volatile bool TrayExitRequested = false;

        static IntPtr ResolveHostWindow(bool findWt) {
            if (_hostHwnd != IntPtr.Zero) return _hostHwnd;
            var targets = TargetWindows(findWt);
            IntPtr cw = GetConsoleWindow();
            for (int i = targets.Count - 1; i >= 0; i--) {
                if (targets[i] != IntPtr.Zero && targets[i] != cw) {
                    _hostHwnd = targets[i];
                    return _hostHwnd;
                }
            }
            if (cw != IntPtr.Zero) _hostHwnd = cw;
            return _hostHwnd;
        }
        public static bool IsHostVisible(bool findWt) {
            IntPtr h = ResolveHostWindow(findWt);
            return h != IntPtr.Zero && IsWindowVisible(h);
        }
        public static void SetHostVisible(bool findWt, bool show) {
            IntPtr h = ResolveHostWindow(findWt);
            if (h == IntPtr.Zero) return;
            if (show) {
                ShowWindow(h, IsIconic(h) ? 9 : 5);
                BringWindowToTop(h);
                SetForegroundWindow(h);
            } else {
                ShowWindow(h, 0);
            }
        }
        public static void EnsureTray(bool findWt, string dataDir) {
            lock (_trayLock) {
                if (!string.IsNullOrEmpty(dataDir)) _trayDir = dataDir;
                if (_trayThread != null && _trayThread.IsAlive) return;
                var ready = new ManualResetEventSlim(false);
                _trayThread = new Thread(() => {
                    IntPtr hIco = IntPtr.Zero;
                    try {
                        var marshal = new System.Windows.Forms.Control();
                        var unused = marshal.Handle;
                        var ni = new System.Windows.Forms.NotifyIcon();
                        using (var bmp = RenderFavicon(32)) {
                            hIco = bmp.GetHicon();
                            ni.Icon = Icon.FromHandle(hIco);
                        }
                        ni.Text = "tether by bunnxr";
                        var menu = new System.Windows.Forms.ContextMenuStrip();
                        var toggleItem = new System.Windows.Forms.ToolStripMenuItem("Show Tether");
                        var folderItem = new System.Windows.Forms.ToolStripMenuItem("Open Tether folder");
                        var exitItem = new System.Windows.Forms.ToolStripMenuItem("Exit Tether");
                        menu.Opening += (s, e) => {
                            toggleItem.Text = IsHostVisible(findWt) ? "Hide Tether" : "Show Tether";
                        };
                        toggleItem.Click += (s, e) => { SetHostVisible(findWt, !IsHostVisible(findWt)); };
                        folderItem.Click += (s, e) => {
                            try { if (!string.IsNullOrEmpty(_trayDir)) Process.Start("explorer.exe", _trayDir); } catch { }
                        };
                        exitItem.Click += (s, e) => {
                            TrayExitRequested = true;
                            SetHostVisible(findWt, true);
                            try { ni.Visible = false; } catch { }
                            try { if (_trayCtx != null) _trayCtx.ExitThread(); } catch { }
                        };
                        menu.Items.Add(toggleItem);
                        menu.Items.Add(folderItem);
                        menu.Items.Add(new System.Windows.Forms.ToolStripSeparator());
                        menu.Items.Add(exitItem);
                        ni.ContextMenuStrip = menu;
                        ni.DoubleClick += (s, e) => { SetHostVisible(findWt, !IsHostVisible(findWt)); };
                        ni.Visible = true;
                        _trayMarshal = marshal;
                        _trayIcon = ni;
                        _trayCtx = new System.Windows.Forms.ApplicationContext();
                        ready.Set();
                        System.Windows.Forms.Application.Run(_trayCtx);
                    } catch {
                        try { ready.Set(); } catch { }
                    } finally {
                        try {
                            if (_trayIcon != null) { _trayIcon.Visible = false; _trayIcon.Dispose(); _trayIcon = null; }
                        } catch { }
                        if (hIco != IntPtr.Zero) { try { DestroyIcon(hIco); } catch { } }
                        try { if (_trayMarshal != null) { _trayMarshal.Dispose(); _trayMarshal = null; } } catch { }
                        _trayCtx = null;
                    }
                });
                _trayThread.SetApartmentState(ApartmentState.STA);
                _trayThread.IsBackground = true;
                _trayThread.Start();
                ready.Wait(2000);
                ready.Dispose();
            }
        }
        public static int ToggleTray(bool findWt, string dataDir) {
            IntPtr h = ResolveHostWindow(findWt);
            if (h == IntPtr.Zero) return 0;
            EnsureTray(findWt, dataDir);
            if (IsWindowVisible(h)) {
                SetHostVisible(findWt, false);
                return 1;
            } else {
                SetHostVisible(findWt, true);
                return 2;
            }
        }
        public static void StopTray() {
            lock (_trayLock) {
                try {
                    if (_trayIcon != null) _trayIcon.Visible = false;
                    if (_trayMarshal != null && _trayMarshal.IsHandleCreated && _trayCtx != null) {
                        var ctx = _trayCtx;
                        _trayMarshal.BeginInvoke(new Action(() => { try { ctx.ExitThread(); } catch { } }));
                    }
                } catch { }
            }
        }

        public static string[] BrailleLogo() {
            string c = "\x1b[38;2;129;145;221m";
            string r = "\x1b[0m";
            return new string[] {
                c + "\u2800\u2800\u2800\u28a0\u2874\u28b6\u28c4\u28e0\u2876\u28b6\u28c4\u2800\u2800\u2800" + r,
                c + "\u2800\u2800\u2800\u28ff\u2801\u2800\u28ff\u28ff\u2800\u2800\u28ff\u2800\u2800\u2800" + r,
                c + "\u2800\u2800\u2800\u28bf\u2840\u2880\u28ff\u28ff\u2840\u2880\u28ff\u2800\u2800\u2800" + r,
                c + "\u2800\u2880\u287e\u281b\u281b\u281b\u281b\u281b\u281b\u281b\u281b\u28b7\u2844\u2800" + r,
                c + "\u2800\u2808\u28b7\u28e4\u28e4\u28e4\u28e4\u28e4\u28e4\u28e4\u28e4\u287e\u2803\u2800" + r
            };
        }
        public static string[] BoxLogo() {
            string c = "\x1b[38;2;129;145;221m";
            string r = "\x1b[0m";
            return new string[] {
                c + "  \u256d\u2500\u256e  \u256d\u2500\u256e  " + r,
                c + "  \u2502 \u2502  \u2502 \u2502  " + r,
                c + "  \u2570\u2500\u2534\u2500\u2500\u2534\u2500\u256f  " + r,
                c + "\u256d\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256e" + r,
                c + "\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f" + r
            };
        }
    }

    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioEndpointVolume {
        int _RegisterControlChangeNotify(); int _UnregisterControlChangeNotify(); int _GetChannelCount(); int _SetMasterVolumeLevel();
        int SetMasterVolumeLevelScalar(float level, ref Guid ctx);
        int _GetMasterVolumeLevel();
        int GetMasterVolumeLevelScalar(out float level);
        int _SetChannelVolumeLevel(); int _SetChannelVolumeLevelScalar(); int _GetChannelVolumeLevel(); int _GetChannelVolumeLevelScalar();
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }
    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection {
        [PreserveSig] int GetCount(out int pcDevices);
        [PreserveSig] int Item(int nDevice, out IMMDevice ppDevice);
    }
    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice { int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface); }
    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint dwStateMask, out IMMDeviceCollection ppDevices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
    }
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator { }
    [ComImport, Guid("4e530b0a-e611-4c77-a3ac-9031d022281b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IApplicationAssociationRegistration {
        [PreserveSig] int QueryCurrentDefault([MarshalAs(UnmanagedType.LPWStr)] string pszQuery, int atQueryType, int alQueryLevel, [MarshalAs(UnmanagedType.LPWStr)] out string ppszAssociation);
    }
    [ComImport, Guid("591209c7-767b-42b2-9fba-44ee4615f2c7")] class ApplicationAssociationRegistration { }

    public static class Native {
        static IAudioEndpointVolume Endpoint(int flow) {
            var en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
            IMMDevice dev;
            Marshal.ThrowExceptionForHR(en.GetDefaultAudioEndpoint(flow, flow == 0 ? 1 : 0, out dev));
            Guid iid = typeof(IAudioEndpointVolume).GUID;
            object o;
            Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, IntPtr.Zero, out o));
            return (IAudioEndpointVolume)o;
        }
        public static int GetVolume() { float v; Marshal.ThrowExceptionForHR(Endpoint(0).GetMasterVolumeLevelScalar(out v)); return (int)Math.Round(v * 100); }
        public static void SetVolume(int pct) { Guid g = Guid.Empty; Marshal.ThrowExceptionForHR(Endpoint(0).SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, pct)) / 100f, ref g)); }
        public static bool GetMute(int flow) { bool m; Marshal.ThrowExceptionForHR(Endpoint(flow).GetMute(out m)); return m; }
        public static void SetMute(int flow, bool m) { Guid g = Guid.Empty; Marshal.ThrowExceptionForHR(Endpoint(flow).SetMute(m, ref g)); }

        [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
        [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        public static void MediaKey(byte vk) { keybd_event(vk, 0, 1, UIntPtr.Zero); keybd_event(vk, 0, 3, UIntPtr.Zero); }
        public static void SendCtrlShift(byte vk) {
            keybd_event(0x11, 0, 0, UIntPtr.Zero);
            keybd_event(0x10, 0, 0, UIntPtr.Zero);
            keybd_event(vk, 0, 0, UIntPtr.Zero);
            System.Threading.Thread.Sleep(35);
            keybd_event(vk, 0, 2, UIntPtr.Zero);
            keybd_event(0x10, 0, 2, UIntPtr.Zero);
            keybd_event(0x11, 0, 2, UIntPtr.Zero);
        }

        delegate bool EnumProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
        [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);
        [DllImport("user32.dll", EntryPoint = "GetWindowThreadProcessId")] static extern uint GetWndPid(IntPtr h, out uint pid);
        [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)] static extern int AssocQueryString(int flags, int str, string pszAssoc, string pszExtra, StringBuilder pszOut, ref uint pcchOut);

        static string AssocExe(string assoc) {
            if (string.IsNullOrEmpty(assoc)) return "";
            uint n = 0;
            AssocQueryString(0x20, 2, assoc, null, null, ref n);
            if (n == 0) return "";
            var sb = new StringBuilder((int)n);
            if (AssocQueryString(0x20, 2, assoc, null, sb, ref n) != 0) return "";
            string s = sb.ToString();
            if (s.EndsWith("OpenWith.exe", StringComparison.OrdinalIgnoreCase)) return "";
            return s;
        }
        public static string DefaultBrowser() {
            string prog = "", exe = "";
            try {
                var reg = (IApplicationAssociationRegistration)(new ApplicationAssociationRegistration());
                string p;
                if (reg.QueryCurrentDefault("https", 1, 1, out p) == 0 && !string.IsNullOrEmpty(p) && !string.Equals(p, "Undecided", StringComparison.OrdinalIgnoreCase)) prog = p;
                else if (reg.QueryCurrentDefault("http", 1, 1, out p) == 0 && !string.IsNullOrEmpty(p) && !string.Equals(p, "Undecided", StringComparison.OrdinalIgnoreCase)) prog = p;
            } catch { }
            if (!string.IsNullOrEmpty(prog)) exe = AssocExe(prog);
            if (string.IsNullOrEmpty(exe)) exe = AssocExe("https");
            if (string.IsNullOrEmpty(exe)) exe = AssocExe("http");
            if (string.IsNullOrEmpty(exe)) exe = AssocExe(".html");
            return prog + "|" + exe;
        }
        public static bool FocusProcessWindow(string procName) {
            if (string.IsNullOrEmpty(procName)) return false;
            var pids = new HashSet<uint>();
            foreach (var p in Process.GetProcessesByName(procName)) {
                try { pids.Add((uint)p.Id); } catch { } finally { try { p.Dispose(); } catch { } }
            }
            if (pids.Count == 0) return false;
            foreach (var h in TopWindows()) {
                uint pid = 0;
                GetWndPid(h, out pid);
                if (pids.Contains(pid)) {
                    UnlockForeground();
                    Focus(h);
                    return true;
                }
            }
            return false;
        }

        public static IntPtr[] TopWindows() {
            var list = new List<IntPtr>();
            EnumWindows((h, l) => {
                if (IsWindowVisible(h) && GetWindowTextLength(h) > 0 && GetWindow(h, 4) == IntPtr.Zero && (GetWindowLong(h, -20) & 0x80) == 0) {
                    int cloaked = 0;
                    try { DwmGetWindowAttribute(h, 14, out cloaked, 4); } catch { }
                    if (cloaked == 0) list.Add(h);
                }
                return true;
            }, IntPtr.Zero);
            return list.ToArray();
        }
        public static void SendWinShiftS() {
            keybd_event(0x5B, 0x5B, 1, UIntPtr.Zero);
            keybd_event(0xA0, 0x2A, 0, UIntPtr.Zero);
            keybd_event(0x53, 0x1F, 0, UIntPtr.Zero);
            Thread.Sleep(60);
            keybd_event(0x53, 0x1F, 2, UIntPtr.Zero);
            keybd_event(0xA0, 0x2A, 2, UIntPtr.Zero);
            keybd_event(0x5B, 0x5B, 3, UIntPtr.Zero);
        }
        public static void UnlockForeground() {
            keybd_event(0x87, 0, 0, UIntPtr.Zero); keybd_event(0x87, 0, 2, UIntPtr.Zero);
            AllowSetForegroundWindow(-1);
        }
        public static bool Focus(IntPtr h) {
            IntPtr fg = GetForegroundWindow();
            uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, IntPtr.Zero), me = GetCurrentThreadId();
            bool attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
            try {
                ShowWindow(h, IsIconic(h) ? 9 : 5);
                BringWindowToTop(h);
                SetForegroundWindow(h);
            } finally { if (attached) AttachThreadInput(me, fgThread, false); }
            return GetForegroundWindow() == h;
        }
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8B70-2C239C295283"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2 {
        [PreserveSig] int GetAudioSessionControl(ref Guid AudioSessionGuid, uint StreamFlags, out IntPtr SessionControl);
        [PreserveSig] int GetSimpleAudioVolume(ref Guid AudioSessionGuid, uint StreamFlags, out IntPtr AudioVolume);
        [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
    }
    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator {
        [PreserveSig] int GetCount(out int count);
        [PreserveSig] int GetSession(int index, out IAudioSessionControl2 session);
    }
    [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2 {
        [PreserveSig] int GetState(out int state);
        [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string val, ref Guid ctx);
        [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
        [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string val, ref Guid ctx);
        [PreserveSig] int GetGroupingParam(out Guid ret);
        [PreserveSig] int SetGroupingParam(ref Guid ov, ref Guid ctx);
        [PreserveSig] int RegisterAudioSessionNotification(IntPtr client);
        [PreserveSig] int UnregisterAudioSessionNotification(IntPtr client);
        [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string ret);
        [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string ret);
        [PreserveSig] int GetProcessId(out uint pid);
        [PreserveSig] int IsSystemSoundsSession();
        [PreserveSig] int SetDuckingPreference(bool optOut);
    }

    public class TeamsProbe {
        public bool Running;
        public bool InCall;
        public bool Ringing;
        public string Title = "";
        public string Caller = "";
        public IntPtr Hwnd = IntPtr.Zero;
        public int UiMuted = -1;
        public int UiCam = -1;
        public int UiHand = -1;
    }

    public static class TeamsHelper {
        delegate bool EnumProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Auto)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll")] static extern bool Process32First(IntPtr snap, ref PE32 pe);
        [DllImport("kernel32.dll")] static extern bool Process32Next(IntPtr snap, ref PE32 pe);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        struct PE32 {
            public uint dwSize, cntUsage, th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID, cntThreads, th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
        }

        static HashSet<uint> TeamsPids() {
            var set = new HashSet<uint>();
            foreach (var nm in new string[] { "ms-teams", "Teams" }) {
                try {
                    foreach (var p in Process.GetProcessesByName(nm)) {
                        try { set.Add((uint)p.Id); } finally { p.Dispose(); }
                    }
                } catch {}
            }
            return set;
        }

        static void CollectActiveCapture(IMMDevice dev, List<uint> pidsOut, ref bool sidMatch) {
            try {
                if (dev == null) return;
                Guid iid = typeof(IAudioSessionManager2).GUID;
                object mgrObj;
                dev.Activate(ref iid, 23, IntPtr.Zero, out mgrObj);
                var mgr = mgrObj as IAudioSessionManager2;
                if (mgr == null) return;
                IAudioSessionEnumerator sesEnum;
                if (mgr.GetSessionEnumerator(out sesEnum) != 0 || sesEnum == null) return;
                int count = 0;
                sesEnum.GetCount(out count);
                for (int i = 0; i < count; i++) {
                    IAudioSessionControl2 c2;
                    if (sesEnum.GetSession(i, out c2) != 0 || c2 == null) continue;
                    int st = 0; uint pid = 0;
                    if (c2.GetState(out st) == 0 && st == 1) {
                        if (c2.GetProcessId(out pid) == 0 && pid != 0) pidsOut.Add(pid);
                        string sid;
                        if (c2.GetSessionIdentifier(out sid) == 0 && !string.IsNullOrEmpty(sid) && sid.IndexOf("teams", StringComparison.OrdinalIgnoreCase) >= 0) {
                            sidMatch = true;
                        }
                    }
                }
            } catch {}
        }

        static List<uint> ActiveCapturePids(out bool sidMatch) {
            var active = new List<uint>();
            sidMatch = false;
            try {
                var en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
                IMMDeviceCollection col;
                if (en.EnumAudioEndpoints(1, 1u, out col) == 0 && col != null) {
                    int n = 0; col.GetCount(out n);
                    for (int i = 0; i < n; i++) {
                        IMMDevice dev;
                        if (col.Item(i, out dev) == 0 && dev != null) CollectActiveCapture(dev, active, ref sidMatch);
                    }
                } else {
                    foreach (int role in new int[] { 0, 2 }) {
                        try { IMMDevice d; en.GetDefaultAudioEndpoint(1, role, out d); CollectActiveCapture(d, active, ref sidMatch); } catch {}
                    }
                }
            } catch {}
            return active;
        }

        static bool CheckMicRegistry() {
            try {
                using (var root = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone")) {
                    if (root == null) return false;
                    foreach (string name in root.GetSubKeyNames()) {
                        if (name.IndexOf("teams", StringComparison.OrdinalIgnoreCase) >= 0) {
                            using (var sk = root.OpenSubKey(name)) {
                                if (sk != null) {
                                    object sObj = sk.GetValue("LastUsedTimeStart"), eObj = sk.GetValue("LastUsedTimeStop");
                                    long s = sObj != null ? Convert.ToInt64(sObj) : 0, e = eObj != null ? Convert.ToInt64(eObj) : 0;
                                    if (s > 0 && e == 0) return true;
                                }
                            }
                        } else if (name.Equals("NonPackaged", StringComparison.OrdinalIgnoreCase)) {
                            using (var np = root.OpenSubKey(name)) {
                                if (np == null) continue;
                                foreach (string npName in np.GetSubKeyNames()) {
                                    if (npName.IndexOf("teams", StringComparison.OrdinalIgnoreCase) < 0) continue;
                                    using (var sk = np.OpenSubKey(npName)) {
                                        if (sk != null) {
                                            object sObj = sk.GetValue("LastUsedTimeStart"), eObj = sk.GetValue("LastUsedTimeStop");
                                            long s = sObj != null ? Convert.ToInt64(sObj) : 0, e = eObj != null ? Convert.ToInt64(eObj) : 0;
                                            if (s > 0 && e == 0) return true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            } catch {}
            return false;
        }

        static Dictionary<uint, uint> ParentMap() {
            var map = new Dictionary<uint, uint>();
            IntPtr snap = CreateToolhelp32Snapshot(2, 0);
            if (snap != IntPtr.Zero && snap != new IntPtr(-1)) {
                try {
                    var pe = new PE32 { dwSize = (uint)Marshal.SizeOf(typeof(PE32)) };
                    if (Process32First(snap, ref pe)) {
                        do { map[pe.th32ProcessID] = pe.th32ParentProcessID; } while (Process32Next(snap, ref pe));
                    }
                } finally { CloseHandle(snap); }
            }
            return map;
        }

        static bool BelongsTo(uint pid, HashSet<uint> roots, Dictionary<uint, uint> parents) {
            if (roots.Contains(pid)) return true;
            uint cur = pid;
            for (int i = 0; i < 6 && parents.ContainsKey(cur); i++) {
                cur = parents[cur];
                if (roots.Contains(cur)) return true;
            }
            return false;
        }

        public static TeamsProbe Probe() {
            var res = new TeamsProbe();
            var pids = TeamsPids();
            if (CheckMicRegistry()) res.InCall = true;

            bool sidMatch;
            var cap = ActiveCapturePids(out sidMatch);
            if (sidMatch) res.InCall = true;
            if (!res.InCall && cap.Count > 0 && pids.Count > 0) {
                var parents = ParentMap();
                foreach (uint cpid in cap) {
                    if (BelongsTo(cpid, pids, parents)) { res.InCall = true; break; }
                }
            }

            if (pids.Count > 0 || res.InCall) res.Running = true;

            IntPtr mainHwnd = IntPtr.Zero, callHwnd = IntPtr.Zero;
            string mainTitle = "", callTitle = "";
            int teamsWins = 0;
            bool extraCallWindow = false;
            EnumWindows((h, l) => {
                if (!IsWindowVisible(h)) return true;
                uint pid; GetWindowThreadProcessId(h, out pid);
                bool ownedByTeams = pids.Contains(pid);
                var sb = new StringBuilder(256);
                int n = GetWindowText(h, sb, 256);
                if (n <= 0) return true;
                string t = sb.ToString().Trim();
                if (t.Length == 0) return true;
                string tl = t.ToLowerInvariant();
                bool isWebTeams = !ownedByTeams && tl.Contains("microsoft teams") && !tl.StartsWith("chat |") && !tl.StartsWith("activity |") && !tl.StartsWith("calendar |");
                if (!ownedByTeams && !isWebTeams) return true;
                if (ownedByTeams) teamsWins++;
                res.Running = true;
                if (tl.Contains("incoming call") || tl.Contains("is calling") || tl.EndsWith("calling") || tl.Contains("ringing")) {
                    res.Ringing = true;
                    res.Caller = t;
                    callHwnd = h;
                    callTitle = t;
                } else if (tl.Contains("meeting compact view") || tl.StartsWith("meeting in ") || tl.StartsWith("call with ")) {
                    extraCallWindow = true;
                    callHwnd = h;
                    callTitle = t;
                } else if (ownedByTeams && callHwnd == IntPtr.Zero &&
                    !tl.StartsWith("chat |") && !tl.StartsWith("activity |") && !tl.StartsWith("calendar |") &&
                    !tl.StartsWith("teams |") && !tl.StartsWith("calls |") && !tl.StartsWith("files |") &&
                    !tl.StartsWith("apps |") && !tl.StartsWith("meet |") && !tl.StartsWith("settings |") &&
                    tl != "microsoft teams" && !tl.StartsWith("loading microsoft teams")) {
                    callHwnd = h;
                    callTitle = t;
                } else if (mainHwnd == IntPtr.Zero) {
                    mainHwnd = h;
                    mainTitle = t;
                }
                return true;
            }, IntPtr.Zero);

            if (!res.InCall && (extraCallWindow || (teamsWins >= 2 && callHwnd != IntPtr.Zero))) {
                res.InCall = true;
            }
            res.Hwnd = callHwnd != IntPtr.Zero ? callHwnd : mainHwnd;
            res.Title = callTitle.Length > 0 ? callTitle : mainTitle;
            if (res.InCall && res.Hwnd != IntPtr.Zero) {
                TriggerUiPoll(res.Hwnd);
                res.UiMuted = _uiMuted;
                res.UiCam   = _uiCam;
                res.UiHand  = _uiHand;
            } else {
                _uiMuted = -1; _uiCam = -1; _uiHand = -1;
            }
            return res;
        }

        static volatile int _uiMuted = -1;
        static volatile int _uiCam   = -1;
        static volatile int _uiHand  = -1;
        static volatile bool _uiBusy = false;
        static int _uiTick = 0;

        static int ParseMicState(string name) {
            if (string.IsNullOrEmpty(name)) return -1;
            string nl = name.ToLowerInvariant();
            if (nl.Contains("unmute")) return 1;
            if (nl.Contains("mute")) return 0;
            return -1;
        }

        static int ParseCamState(string name) {
            if (string.IsNullOrEmpty(name)) return -1;
            string nl = name.ToLowerInvariant();
            if (nl.Contains("turn camera off") || nl.Contains("stop camera") || nl.Contains("camera off")) return 1;
            if (nl.Contains("turn camera on") || nl.Contains("start camera") || nl.Contains("camera on")) return 0;
            return -1;
        }

        static int ParseHandState(string name) {
            if (string.IsNullOrEmpty(name)) return -1;
            string nl = name.ToLowerInvariant();
            if (nl.Contains("lower")) return 1;
            if (nl.Contains("raise")) return 0;
            return -1;
        }

        static List<IntPtr> CandidateWindows(IntPtr primary) {
            var wins = new List<IntPtr>();
            if (primary != IntPtr.Zero) wins.Add(primary);
            var pids = TeamsPids();
            if (pids.Count == 0) return wins;
            EnumWindows((h, l) => {
                if (h == primary || !IsWindowVisible(h)) return true;
                uint pid; GetWindowThreadProcessId(h, out pid);
                if (!pids.Contains(pid)) return true;
                var sb = new StringBuilder(64);
                if (GetWindowText(h, sb, 64) > 0) wins.Add(h);
                return true;
            }, IntPtr.Zero);
            return wins;
        }

        static AutomationElement FindControl(IntPtr hwnd, string kind, out int curState) {
            curState = -1;
            if (hwnd == IntPtr.Zero) return null;
            try {
                var root = AutomationElement.FromHandle(hwnd);
                if (root == null) return null;
                var cond = new OrCondition(
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.SplitButton)
                );
                var btns = root.FindAll(TreeScope.Descendants, cond);
                foreach (AutomationElement b in btns) {
                    string aid = "", nm = "";
                    try { aid = b.Current.AutomationId ?? ""; nm = b.Current.Name ?? ""; } catch { continue; }
                    string al = aid.ToLowerInvariant(), nl = nm.ToLowerInvariant();
                    if (kind == "mute" && (al == "microphone-button" || ((nl.Contains("mute mic") || nl.Contains("unmute mic") || nl.Contains("mute microphone") || nl.Contains("unmute microphone") || nl.Contains("ctrl+shift+m")) && !nl.Contains("unmute all")))) {
                        curState = ParseMicState(nm);
                        return b;
                    }
                    if (kind == "cam" && (al == "camera-button" || al == "video-button" || nl.Contains("turn camera") || nl.Contains("ctrl+shift+o"))) {
                        curState = ParseCamState(nm);
                        return b;
                    }
                    if (kind == "hand" && (al == "raisehands-button" || al == "raise-hand-button" || nl.Contains("raise hand") || nl.Contains("lower hand") || nl.Contains("raise your hand") || nl.Contains("lower your hand") || nl.Contains("ctrl+shift+k"))) {
                        curState = ParseHandState(nm);
                        return b;
                    }
                    if (kind == "share" && (al == "share-button" || nl.Contains("share content") || nl.Contains("stop sharing") || nl.Contains("ctrl+shift+e"))) {
                        return b;
                    }
                    if (kind == "leave" && (al == "hangup-button" || al == "hang-up-button" || al == "leave-button" || al == "end-call-button" || nl == "leave" || nl.StartsWith("leave ") || nl.Contains("hang up") || nl.Contains("end call") || nl.Contains("ctrl+shift+h"))) {
                        return b;
                    }
                }
            } catch {}
            return null;
        }

        static AutomationElement FindControlAny(IntPtr primary, string kind, out int curState, out IntPtr foundHwnd) {
            curState = -1;
            foundHwnd = primary;
            foreach (var w in CandidateWindows(primary)) {
                var el = FindControl(w, kind, out curState);
                if (el != null) { foundHwnd = w; return el; }
            }
            return null;
        }

        static void ReadUiStates(IntPtr hwnd) {
            try {
                var root = AutomationElement.FromHandle(hwnd);
                if (root == null) return;
                var btns = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                int m = -1, c = -1, h = -1;
                foreach (AutomationElement b in btns) {
                    string aid = "", nm = "";
                    try { aid = b.Current.AutomationId ?? ""; nm = b.Current.Name ?? ""; } catch { continue; }
                    string al = aid.ToLowerInvariant(), nl = nm.ToLowerInvariant();
                    if (m < 0 && (al == "microphone-button" || nl.Contains("mute mic") || nl.Contains("unmute mic") || nl.Contains("ctrl+shift+m"))) m = ParseMicState(nm);
                    else if (c < 0 && (al == "camera-button" || al == "video-button" || nl.Contains("turn camera") || nl.Contains("ctrl+shift+o"))) c = ParseCamState(nm);
                    else if (h < 0 && (al == "raisehands-button" || al == "raise-hand-button" || nl.Contains("raise hand") || nl.Contains("lower hand") || nl.Contains("ctrl+shift+k"))) h = ParseHandState(nm);
                    if (m >= 0 && c >= 0 && h >= 0) break;
                }
                if (m >= 0) _uiMuted = m;
                if (c >= 0) _uiCam   = c;
                if (h >= 0) _uiHand  = h;
            } catch {}
        }

        static void TriggerUiPoll(IntPtr hwnd) {
            int now = Environment.TickCount;
            if (_uiBusy || unchecked(now - _uiTick) < 1100) return;
            _uiBusy = true;
            _uiTick = now;
            ThreadPool.QueueUserWorkItem(_ => {
                try { ReadUiStates(hwnd); } finally { _uiBusy = false; }
            });
        }

        public static bool InvokeControl(string kind, int wantState, byte fallbackVk) {
            var p = Probe();
            if (p.Hwnd == IntPtr.Zero) return false;
            int curState; IntPtr targetHwnd;
            var el = FindControlAny(p.Hwnd, kind, out curState, out targetHwnd);
            if (el != null && wantState >= 0 && curState == wantState) {
                if (kind == "mute") _uiMuted = curState;
                else if (kind == "cam") _uiCam = curState;
                else if (kind == "hand") _uiHand = curState;
                return true;
            }
            bool clicked = false;
            if (el != null) {
                try {
                    object pat;
                    if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) {
                        ((InvokePattern)pat).Invoke();
                        clicked = true;
                    } else if (el.TryGetCurrentPattern(TogglePattern.Pattern, out pat)) {
                        ((TogglePattern)pat).Toggle();
                        clicked = true;
                    }
                } catch {}
            }
            if (!clicked && fallbackVk != 0) {
                Native.UnlockForeground();
                Native.Focus(targetHwnd);
                Thread.Sleep(60);
                Native.SendCtrlShift(fallbackVk);
                clicked = true;
            }
            if (clicked && (kind == "mute" || kind == "cam" || kind == "hand")) {
                Thread.Sleep(80);
                int newState;
                FindControl(targetHwnd, kind, out newState);
                if (newState >= 0) {
                    if (kind == "mute") _uiMuted = newState;
                    else if (kind == "cam") _uiCam = newState;
                    else if (kind == "hand") _uiHand = newState;
                } else if (wantState >= 0) {
                    if (kind == "mute") _uiMuted = wantState;
                    else if (kind == "cam") _uiCam = wantState;
                    else if (kind == "hand") _uiHand = wantState;
                }
            }
            return clicked;
        }

        public static bool LeaveCall() {
            var p = Probe();
            if (p.Hwnd == IntPtr.Zero) return false;
            int s; IntPtr targetHwnd;
            var el = FindControlAny(p.Hwnd, "leave", out s, out targetHwnd);
            if (el == null) {
                IntPtr mHwnd;
                if (FindControlAny(p.Hwnd, "mute", out s, out mHwnd) != null) targetHwnd = mHwnd;
            }
            bool triedUia = false;
            if (el != null) {
                try {
                    object pat;
                    if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) {
                        ((InvokePattern)pat).Invoke();
                        triedUia = true;
                    }
                } catch {}
            }
            if (triedUia) {
                Thread.Sleep(240);
                int s2;
                if (FindControl(targetHwnd, "leave", out s2) == null && !Probe().InCall) return true;
            }
            Native.UnlockForeground();
            Native.Focus(targetHwnd);
            Thread.Sleep(80);
            Native.SendCtrlShift(0x48);
            return true;
        }

        public static bool SendAction(byte vk) {
            var p = Probe();
            if (p.Hwnd == IntPtr.Zero) return false;
            Native.UnlockForeground();
            Native.Focus(p.Hwnd);
            Thread.Sleep(60);
            Native.SendCtrlShift(vk);
            return true;
        }

        public static bool FocusWindow() {
            var p = Probe();
            if (p.Hwnd == IntPtr.Zero) return false;
            Native.UnlockForeground();
            return Native.Focus(p.Hwnd);
        }
    }

    public class DcFrame { public int Op; public string Json; }
    public class DiscordPipe {
        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        static extern bool WaitNamedPipe(string name, int timeout);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool PeekNamedPipe(IntPtr hPipe, IntPtr buf, uint size, IntPtr read, out uint avail, IntPtr left);
        NamedPipeClientStream _pipe;
        public bool IsOpen { get { return _pipe != null && _pipe.IsConnected; } }
        public bool Open() {
            Close();
            for (int i = 0; i < 10; i++) {
                string name = "discord-ipc-" + i;
                if (!WaitNamedPipe(@"\\.\pipe\" + name, 20)) continue;
                try {
                    var p = new NamedPipeClientStream(".", name, PipeDirection.InOut);
                    p.Connect(150);
                    _pipe = p;
                    return true;
                } catch {}
            }
            return false;
        }
        public void Close() {
            if (_pipe != null) { try { _pipe.Dispose(); } catch {} _pipe = null; }
        }
        public void Send(int op, string json) {
            if (!IsOpen) throw new Exception("pipe closed");
            byte[] body = Encoding.UTF8.GetBytes(json);
            byte[] pkt = new byte[8 + body.Length];
            BitConverter.GetBytes(op).CopyTo(pkt, 0);
            BitConverter.GetBytes(body.Length).CopyTo(pkt, 4);
            Buffer.BlockCopy(body, 0, pkt, 8, body.Length);
            _pipe.Write(pkt, 0, pkt.Length);
            _pipe.Flush();
        }
        public DcFrame ReadNonBlocking() {
            if (!IsOpen) return null;
            uint avail = 0;
            if (!PeekNamedPipe(_pipe.SafePipeHandle.DangerousGetHandle(), IntPtr.Zero, 0, IntPtr.Zero, out avail, IntPtr.Zero)) {
                Close(); return null;
            }
            if (avail < 8) return null;
            byte[] hdr = ReadExact(8);
            int op = BitConverter.ToInt32(hdr, 0);
            int len = BitConverter.ToInt32(hdr, 4);
            if (len < 0 || len > 4 * 1024 * 1024) { Close(); return null; }
            byte[] body = ReadExact(len);
            return new DcFrame { Op = op, Json = Encoding.UTF8.GetString(body) };
        }
        byte[] ReadExact(int n) {
            byte[] b = new byte[n]; int off = 0;
            while (off < n) {
                int r = _pipe.Read(b, off, n - off);
                if (r <= 0) throw new Exception("eof");
                off += r;
            }
            return b;
        }
    }

    public static class SysInfo {
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
        [DllImport("kernel32.dll")]
        static extern ulong GetTickCount64();
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX buf);

        [StructLayout(LayoutKind.Sequential)]
        struct MEMORYSTATUSEX {
            public uint dwLength;
            public uint dwMemoryLoad;
            public ulong ullTotalPhys, ullAvailPhys, ullTotalPageFile, ullAvailPageFile, ullTotalVirtual, ullAvailVirtual, ullAvailExtendedVirtual;
        }

        static long _pIdle, _pKernel, _pUser;
        static bool _cpuInit;

        public static void InitCpu() {
            long i, k, u;
            if (GetSystemTimes(out i, out k, out u)) { _pIdle = i; _pKernel = k; _pUser = u; _cpuInit = true; }
        }

        public static int CpuPercent() {
            long i, k, u;
            if (!GetSystemTimes(out i, out k, out u)) return 0;
            if (!_cpuInit) { _pIdle = i; _pKernel = k; _pUser = u; _cpuInit = true; return 0; }
            long di = i - _pIdle, dk = k - _pKernel, du = u - _pUser;
            _pIdle = i; _pKernel = k; _pUser = u;
            long dt = dk + du;
            if (dt <= 0) return 0;
            int pct = (int)Math.Round((dt - di) * 100.0 / dt);
            if (pct < 0) return 0;
            return pct > 100 ? 100 : pct;
        }

        public static ulong[] RamBytes() {
            var ms = new MEMORYSTATUSEX { dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX)) };
            if (!GlobalMemoryStatusEx(ref ms)) return new ulong[] { 0, 0 };
            return new ulong[] { ms.ullTotalPhys, ms.ullAvailPhys };
        }

        public static int UptimeSec() {
            return (int)(GetTickCount64() / 1000UL);
        }

        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll")] static extern bool Process32First(IntPtr snap, ref PE32 pe);
        [DllImport("kernel32.dll")] static extern bool Process32Next(IntPtr snap, ref PE32 pe);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        struct PE32 {
            public uint dwSize, cntUsage, th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID, cntThreads, th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
        }

        public static int[] ParentPairs() {
            var list = new List<int>();
            IntPtr snap = CreateToolhelp32Snapshot(2, 0);
            if (snap != IntPtr.Zero && snap != new IntPtr(-1)) {
                try {
                    var pe = new PE32 { dwSize = (uint)Marshal.SizeOf(typeof(PE32)) };
                    if (Process32First(snap, ref pe)) {
                        do {
                            list.Add((int)pe.th32ProcessID);
                            list.Add((int)pe.th32ParentProcessID);
                        } while (Process32Next(snap, ref pe));
                    }
                } finally { CloseHandle(snap); }
            }
            return list.ToArray();
        }
    }

    public class HookReq {
        public string Id;
        public string Body;
        public string Decision = "ask";
        public string Reason = "";
        public ManualResetEventSlim Done = new ManualResetEventSlim(false);
    }

    public static class HookBridge {
        static TcpListener _lis;
        static Thread _th;
        static string _token = "";
        static volatile bool _run;
        static ConcurrentQueue<HookReq> _inbox = new ConcurrentQueue<HookReq>();
        static ConcurrentDictionary<string, HookReq> _wait = new ConcurrentDictionary<string, HookReq>();
        public static int Port { get; private set; }

        public static int Start(string token) {
            Stop();
            _token = token ?? "";
            _lis = new TcpListener(IPAddress.Loopback, 0);
            _lis.Start();
            Port = ((IPEndPoint)_lis.LocalEndpoint).Port;
            _run = true;
            _th = new Thread(AcceptLoop) { IsBackground = true };
            _th.Start();
            return Port;
        }

        public static void Stop() {
            _run = false;
            try { if (_lis != null) _lis.Stop(); } catch {}
            _lis = null;
            Port = 0;
            ResolveAll("ask", "Agent stopped");
        }

        public static HookReq[] Drain() {
            var list = new List<HookReq>();
            HookReq r;
            while (_inbox.TryDequeue(out r)) list.Add(r);
            return list.ToArray();
        }

        public static bool Resolve(string id, string decision, string reason) {
            HookReq r;
            if (!_wait.TryRemove(id ?? "", out r)) return false;
            r.Decision = string.IsNullOrEmpty(decision) ? "ask" : decision;
            r.Reason = reason ?? "";
            r.Done.Set();
            return true;
        }

        public static void ResolveAll(string decision, string reason) {
            HookReq r;
            while (_inbox.TryDequeue(out r)) {
                HookReq ignored;
                _wait.TryRemove(r.Id, out ignored);
                r.Decision = decision ?? "ask";
                r.Reason = reason ?? "";
                r.Done.Set();
            }
            foreach (var k in _wait.Keys) Resolve(k, decision, reason);
        }

        static void AcceptLoop() {
            while (_run && _lis != null) {
                try {
                    TcpClient cli = _lis.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(HandleObj, cli);
                } catch { if (!_run) break; }
            }
        }

        static string Esc(string s) {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder(s.Length + 8);
            foreach (char ch in s) {
                if (ch == '\\') sb.Append("\\\\");
                else if (ch == '"') sb.Append("\\\"");
                else if (ch == '\r') sb.Append("\\r");
                else if (ch == '\n') sb.Append("\\n");
                else if (ch == '\t') sb.Append("\\t");
                else if (ch >= ' ') sb.Append(ch);
            }
            return sb.ToString();
        }

        static void WriteHttp(NetworkStream ns, int code, string json) {
            byte[] body = Encoding.UTF8.GetBytes(json ?? "{}");
            string status = code == 200 ? "200 OK" : (code == 403 ? "403 Forbidden" : "400 Bad Request");
            string hdr = string.Format("HTTP/1.1 {0}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {1}\r\nConnection: close\r\n\r\n", status, body.Length);
            byte[] hb = Encoding.ASCII.GetBytes(hdr);
            ns.Write(hb, 0, hb.Length);
            ns.Write(body, 0, body.Length);
            ns.Flush();
        }

        static void HandleObj(object state) {
            var cli = (TcpClient)state;
            try {
                using (cli) {
                    cli.ReceiveTimeout = 5000;
                    cli.SendTimeout = 5000;
                    NetworkStream ns = cli.GetStream();
                    byte[] buf = new byte[8192];
                    using (var ms = new MemoryStream()) {
                        int hdrEnd = -1;
                        while (ms.Length < 65536) {
                            int n = ns.Read(buf, 0, buf.Length);
                            if (n <= 0) break;
                            ms.Write(buf, 0, n);
                            byte[] cur = ms.GetBuffer();
                            int len = (int)ms.Length;
                            for (int i = 0; i <= len - 4; i++) {
                                if (cur[i] == 13 && cur[i + 1] == 10 && cur[i + 2] == 13 && cur[i + 3] == 10) { hdrEnd = i; break; }
                            }
                            if (hdrEnd >= 0) break;
                        }
                        if (hdrEnd < 0) { WriteHttp(ns, 400, "{\"decision\":\"ask\"}"); return; }
                        byte[] all = ms.ToArray();
                        string head = Encoding.ASCII.GetString(all, 0, hdrEnd);
                        string[] lines = head.Split(new string[] { "\r\n" }, StringSplitOptions.None);
                        if (lines.Length == 0 || !lines[0].StartsWith("POST /hook")) { WriteHttp(ns, 400, "{\"decision\":\"ask\"}"); return; }
                        int cl = 0; string tok = "";
                        for (int i = 1; i < lines.Length; i++) {
                            int c = lines[i].IndexOf(':');
                            if (c <= 0) continue;
                            string k = lines[i].Substring(0, c).Trim();
                            string v = lines[i].Substring(c + 1).Trim();
                            if (k.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) int.TryParse(v, out cl);
                            else if (k.Equals("X-Tether-Token", StringComparison.OrdinalIgnoreCase)) tok = v;
                        }
                        if (!string.IsNullOrEmpty(_token) && !string.Equals(tok, _token, StringComparison.Ordinal)) {
                            WriteHttp(ns, 403, "{\"decision\":\"ask\"}");
                            return;
                        }
                        if (cl <= 0 || cl > 262144) { WriteHttp(ns, 400, "{\"decision\":\"ask\"}"); return; }
                        int bodyStart = hdrEnd + 4;
                        byte[] bodyBytes = new byte[cl];
                        int have = Math.Min(cl, all.Length - bodyStart);
                        if (have > 0) Buffer.BlockCopy(all, bodyStart, bodyBytes, 0, have);
                        while (have < cl) {
                            int n = ns.Read(bodyBytes, have, cl - have);
                            if (n <= 0) break;
                            have += n;
                        }
                        var req = new HookReq { Id = Guid.NewGuid().ToString("N").Substring(0, 16), Body = Encoding.UTF8.GetString(bodyBytes, 0, have) };
                        _wait[req.Id] = req;
                        _inbox.Enqueue(req);
                        if (!req.Done.Wait(90000)) {
                            HookReq rem;
                            _wait.TryRemove(req.Id, out rem);
                            req.Decision = "ask";
                            req.Reason = "Timed out waiting for phone";
                        }
                        WriteHttp(ns, 200, string.Format("{{\"decision\":\"{0}\",\"reason\":\"{1}\"}}", Esc(req.Decision), Esc(req.Reason)));
                    }
                }
            } catch {}
        }
    }

    public class WpnRow { public long Id; public string Payload; public string App; }

    public static class WpnDb {
        const string L = "winsqlite3.dll";
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_open_v2(byte[] f, out IntPtr db, int flags, IntPtr vfs);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_close_v2(IntPtr db);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_busy_timeout(IntPtr db, int ms);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int n, out IntPtr stmt, IntPtr tail);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_bind_int64(IntPtr stmt, int i, long v);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_step(IntPtr stmt);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern long sqlite3_column_int64(IntPtr stmt, int i);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern IntPtr sqlite3_column_blob(IntPtr stmt, int i);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_column_bytes(IntPtr stmt, int i);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_finalize(IntPtr stmt);
        [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern IntPtr sqlite3_errmsg(IntPtr db);

        static byte[] Z(string s) { return Encoding.UTF8.GetBytes(s + "\0"); }

        static string Col(IntPtr st, int i) {
            IntPtr p = sqlite3_column_blob(st, i);
            int n = sqlite3_column_bytes(st, i);
            if (p == IntPtr.Zero || n <= 0) return "";
            byte[] b = new byte[n];
            Marshal.Copy(p, b, 0, n);
            return Encoding.UTF8.GetString(b);
        }

        static IntPtr Open(string path) {
            IntPtr db;
            int rc = sqlite3_open_v2(Z(path), out db, 1, IntPtr.Zero);
            if (rc != 0) { if (db != IntPtr.Zero) sqlite3_close_v2(db); throw new Exception("sqlite open failed: " + rc); }
            sqlite3_busy_timeout(db, 2000);
            return db;
        }

        static IntPtr Prep(IntPtr db, string sql) {
            IntPtr st;
            int rc = sqlite3_prepare_v2(db, Z(sql), -1, out st, IntPtr.Zero);
            if (rc != 0) throw new Exception("sqlite prepare failed: " + Marshal.PtrToStringAnsi(sqlite3_errmsg(db)));
            return st;
        }

        public static long MaxId(string path) {
            IntPtr db = Open(path);
            try {
                IntPtr st = Prep(db, "SELECT IFNULL(MAX(Id), 0) FROM Notification");
                try { return sqlite3_step(st) == 100 ? sqlite3_column_int64(st, 0) : 0; }
                finally { sqlite3_finalize(st); }
            } finally { sqlite3_close_v2(db); }
        }

        public static List<WpnRow> Since(string path, long lastId) {
            var rows = new List<WpnRow>();
            IntPtr db = Open(path);
            try {
                IntPtr st = Prep(db,
                    "SELECT n.Id, n.Payload, IFNULL(h.PrimaryId, '') FROM Notification n " +
                    "LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId " +
                    "WHERE n.Type = 'toast' AND n.Id > ?1 ORDER BY n.Id");
                try {
                    sqlite3_bind_int64(st, 1, lastId);
                    while (sqlite3_step(st) == 100) {
                        rows.Add(new WpnRow { Id = sqlite3_column_int64(st, 0), Payload = Col(st, 1), App = Col(st, 2) });
                    }
                } finally { sqlite3_finalize(st); }
            } finally { sqlite3_close_v2(db); }
            return rows;
        }
    }
}
"@
try {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $coreHash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($CoreCs))) -replace '-', '').Substring(0, 12).ToLower()
    } finally { $sha.Dispose() }
    $CoreNs  = "Tether_$coreHash"
    $CoreDll = Join-Path $Dir "tether-core-$coreHash.dll"
    if (-not ("$CoreNs.SysInfo" -as [type])) {
        if (Test-Path $CoreDll) {
            try { [void][Reflection.Assembly]::LoadFrom($CoreDll) } catch { Remove-Item $CoreDll -Force -ErrorAction SilentlyContinue }
        }
        if (-not ("$CoreNs.SysInfo" -as [type])) {
            Get-ChildItem -Path $Dir -Filter "tether-core-*.dll" -ErrorAction SilentlyContinue | ForEach-Object {
                try { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue } catch {}
            }
            $coreSrc = $CoreCs.Replace("__NS__", $CoreNs)
            Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
            try {
                Add-Type -Language CSharp -TypeDefinition $coreSrc -ReferencedAssemblies System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes -OutputAssembly $CoreDll
                [void][Reflection.Assembly]::LoadFrom($CoreDll)
            } catch {
                Add-Type -Language CSharp -TypeDefinition $coreSrc -ReferencedAssemblies System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
            }
        }
    }
    $script:T_Shell  = "$CoreNs.ShellIcon"   -as [type]
    $script:T_Native = "$CoreNs.Native"      -as [type]
    $script:T_Sys    = "$CoreNs.SysInfo"     -as [type]
    $script:T_Teams  = "$CoreNs.TeamsHelper" -as [type]
    $script:T_Hook   = "$CoreNs.HookBridge"  -as [type]
    $script:T_Pipe   = "$CoreNs.DiscordPipe" -as [type]
    $script:T_Wpn    = "$CoreNs.WpnDb"       -as [type]
    $CoreReady = $script:T_Sys -ne $null -and $script:T_Shell -ne $null
    if ($CoreReady) {
        $script:T_Sys::InitCpu()
        if (-not (Test-Path $IcoFile)) {
            Add-Type -AssemblyName System.Drawing
            $script:T_Shell::SaveIco($IcoFile, 48)
        }
        $script:ShellVt = $script:T_Shell::EnableVt() -or [bool]$env:WT_SESSION
        $script:ShellReady = $true
    }
} catch {}

$PcName = ($PcName -replace '[^A-Za-z0-9._-]', '-')
if ($PcName.Length -gt 40) { $PcName = $PcName.Substring(0, 40) }

$script:PinActive = $false
$script:PinTop    = 8
$script:PinWinH   = 0
$script:PinWinW   = 0

function Draw-HeaderLines {
    $e = [char]27
    $rows = if ($env:WT_SESSION) { $script:T_Shell::BrailleLogo() } else { $script:T_Shell::BoxLogo() }
    $meta = @(
        "",
        "  ${e}[1;38;2;232;235;244mtether${e}[0;38;2;139;147;167m by bunnxr${e}[0m",
        "  ${e}[38;2;129;145;221m$PcName${e}[0;38;2;77;84;112m  $env:USERNAME${e}[0m",
        "",
        ""
    )
    [Console]::Write("${e}[1;1H${e}[2K")
    for ($i = 0; $i -lt $rows.Count; $i++) {
        $r = $i + 2
        [Console]::Write("${e}[${r};1H${e}[2K  " + $rows[$i] + $meta[$i])
    }
    $ruleW = [math]::Max(20, [math]::Min(58, [Console]::WindowWidth - 4))
    $rule = New-Object string ([char]0x2500), $ruleW
    [Console]::Write("${e}[7;1H${e}[2K  ${e}[38;2;42;47;69m$rule${e}[0m")
}

function Reset-BannerPin {
    if (-not $script:PinActive) { return }
    $script:PinActive = $false
    try {
        $e = [char]27
        $h = [Console]::WindowHeight
        [Console]::Write("${e}[r${e}[${h};1H`n")
    } catch {}
}

function Sync-BannerPin {
    if (-not $script:PinActive) { return }
    try {
        if ([Console]::IsOutputRedirected) { return }
        $winH = [Console]::WindowHeight
        $winW = [Console]::WindowWidth
        if ($winH -lt 14) { Reset-BannerPin; return }
        if ($winH -ne $script:PinWinH -or $winW -ne $script:PinWinW) {
            $e = [char]27
            $curRow = [math]::Max($script:PinTop, [math]::Min($winH, [Console]::CursorTop + 1))
            [Console]::Write("${e}[r")
            Draw-HeaderLines
            [Console]::Write("${e}[$($script:PinTop);${winH}r${e}[${curRow};1H")
            $script:PinWinH = $winH
            $script:PinWinW = $winW
        }
    } catch {}
}

function Set-ShellIdentity([bool]$force = $false) {
    try {
        if ($force -or $Host.UI.RawUI.WindowTitle -cne $ShellTitle) {
            $Host.UI.RawUI.WindowTitle = $ShellTitle
            if ($script:ShellVt) { [Console]::Write("$([char]27)]0;$ShellTitle$([char]7)") }
        }
    } catch {}
    if ($script:ShellReady) { $script:T_Shell::ApplyIcon([bool]$env:WT_SESSION) }
    Sync-BannerPin
}

function Show-Banner {
    if ($script:ShellReady -and $script:ShellVt) {
        try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
        try {
            if (-not [Console]::IsOutputRedirected -and [Console]::WindowHeight -ge 14) {
                $e = [char]27
                $winH = [Console]::WindowHeight
                $winW = [Console]::WindowWidth
                [Console]::Write("${e}[2J${e}[H")
                Draw-HeaderLines
                [Console]::Write("${e}[$($script:PinTop);${winH}r${e}[$($script:PinTop);1H")
                $script:PinWinH = $winH
                $script:PinWinW = $winW
                $script:PinActive = $true
                return
            }
        } catch {}
        Write-Host ""
        $rows = if ($env:WT_SESSION) { $script:T_Shell::BrailleLogo() } else { $script:T_Shell::BoxLogo() }
        $meta = @(
            "",
            "  \x1b[1;38;2;232;235;244mtether\x1b[0;38;2;139;147;167m by bunnxr\x1b[0m",
            "  \x1b[38;2;129;145;221m$PcName\x1b[0;38;2;77;84;112m  $env:USERNAME\x1b[0m",
            "",
            ""
        )
        for ($i = 0; $i -lt $rows.Count; $i++) {
            $right = $meta[$i] -replace '\\x1b', "$([char]27)"
            Write-Host ("  " + $rows[$i] + $right)
        }
        Write-Host ""
    } else {
        Write-Host ""
        Write-Host "  $ShellTitle" -ForegroundColor Cyan
        Write-Host ""
    }
}
Set-ShellIdentity $true

function Log([string]$msg) {
    Sync-BannerPin
    $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
    Write-Host $line
    try { Add-Content -Path $LogFile -Value $line -Encoding UTF8 } catch {}
}
function NowMs { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

# ---------------- agent settings: owner email, power controls, clipboard sync ----------------
# Saved in config.json. Only "off" choices are stored (powerOff / clipOff), so new features default on;
# older versions wrote "power", which is ignored.
function ConvertTo-ActionList($rawList) {
    $out = New-Object System.Collections.Generic.List[object]
    foreach ($item in @($rawList)) {
        if (-not $item) { continue }
        $aid = ([string]$item.id).Trim()
        if (-not $aid) { continue }
        if ($aid.Length -gt 40) { $aid = $aid.Substring(0, 40) }
        $lbl = ([string]$item.label).Trim()
        if ($lbl.Length -gt 40) { $lbl = $lbl.Substring(0, 40) }
        $url = ([string]$item.url).Trim()
        if ($PresetCatalog.ContainsKey($aid)) {
            $p = @{}
            foreach ($k in $PresetCatalog[$aid].Keys) { $p[$k] = $PresetCatalog[$aid][$k] }
            if ($lbl) { $p.label = $lbl }
            [void]$out.Add($p)
        } elseif ($url -and $url -match '^https?://') {
            if ($url.Length -gt 500) { $url = $url.Substring(0, 500) }
            [void]$out.Add(@{ id = $aid; label = $(if ($lbl) { $lbl } else { "Website" }); kind = "site"; url = $url })
        }
        if ($out.Count -ge 10) { break }
    }
    return @($out.ToArray())
}

$Config = [pscustomobject]@{ email = ""; powerOff = $false; clipOff = $false; discordOff = $false; approvalsOff = $false; actions = $null }
if (Test-Path $ConfigFile) {
    try {
        $c = Get-Content $ConfigFile -Raw | ConvertFrom-Json
        if ($c.email) { $Config.email = [string]$c.email }
        if ($c.powerOff) { $Config.powerOff = $true }
        if ($c.clipOff) { $Config.clipOff = $true }
        if ($c.discordOff) { $Config.discordOff = $true }
        if ($c.approvalsOff) { $Config.approvalsOff = $true }
        if ($c.PSObject.Properties["actions"] -and $null -ne $c.actions) {
            $Config.actions = @(ConvertTo-ActionList $c.actions | ForEach-Object {
                $obj = [pscustomobject]@{ id = $_.id; label = $_.label }
                if ($_.url -and $_.kind -eq "site") {
                    $obj | Add-Member -NotePropertyName kind -NotePropertyValue "site"
                    $obj | Add-Member -NotePropertyName url  -NotePropertyValue $_.url
                }
                $obj
            })
            $script:Actions = @(ConvertTo-ActionList $Config.actions)
        }
    } catch {}
}
$EmailRe = '^[^@\s]+@[^@\s]+\.[^@\s]+$'
function Save-Config { $Config | ConvertTo-Json -Depth 6 | Set-Content -Path $ConfigFile -Encoding UTF8 }
function OnOff([bool]$b) { if ($b) { "on" } else { "off" } }

function Read-Email {
    Write-Host "  Enter the email of the person who will use this PC from the panel."
    Write-Host "  Only that account (logged in through Cloudflare Access) will see and control it."
    do {
        $e = (Read-Host "  Email").Trim()
        if ($e -notmatch $EmailRe) { Write-Host "  That doesn't look like an email, try again." -ForegroundColor Yellow }
    } until ($e -match $EmailRe)
    return $e
}

function Show-Settings {
    while ($true) {
        Write-Host ""
        Write-Host "  Tether agent settings" -ForegroundColor Cyan
        Write-Host ("  1) Email            " + $Config.email)
        Write-Host ("  2) Power controls   " + (OnOff (-not $Config.powerOff)).PadRight(5) + "lock / sleep / restart / shut down from the panel")
        Write-Host ("  3) Clipboard sync   " + (OnOff (-not $Config.clipOff)).PadRight(5) + "share this PC's clipboard text with the panel")
        Write-Host ("  4) Discord voice    " + (OnOff (-not $Config.discordOff)).PadRight(5) + "view voice channel and control Discord mic")
        Write-Host ("  5) Tool approvals   " + (OnOff (-not $Config.approvalsOff)).PadRight(5) + "approve Claude Code & Antigravity tools from the panel")
        Write-Host  "  6) Start the agent"
        $choice = (Read-Host "  Choose 1-6 (Enter = start)").Trim()
        switch ($choice) {
            "1" { Write-Host ""; $Config.email = Read-Email; Save-Config }
            "2" { $Config.powerOff = -not $Config.powerOff; Save-Config }
            "3" { $Config.clipOff = -not $Config.clipOff; Save-Config }
            "4" { $Config.discordOff = -not $Config.discordOff; Save-Config }
            "5" { $Config.approvalsOff = -not $Config.approvalsOff; Save-Config }
            { $_ -in @("", "6") } { Write-Host ""; return }
            default { Write-Host "  Type a number from 1 to 6." -ForegroundColor Yellow }
        }
    }
}

# Counts down; S opens the settings, Enter starts now. Without a console to read keys from
# (ISE, redirected input) it just starts.
function Wait-SettingsKey([int]$seconds) {
    try {
        while ([Console]::KeyAvailable) { [void][Console]::ReadKey($true) }
        for ($t = $seconds * 10; $t -gt 0; $t--) {
            if ($t % 10 -eq 0) { Write-Host ("`r  Starting in {0} s. Press S for settings, Enter to start now. " -f ($t / 10)) -NoNewline }
            if ([Console]::KeyAvailable) {
                $k = [Console]::ReadKey($true)
                if ($k.Key -eq "S") { Write-Host ""; return $true }
                if ($k.Key -eq "Enter") { break }
            }
            Start-Sleep -Milliseconds 100
        }
        Write-Host ""
    } catch {}
    return $false
}

# -Reset / -Power still work for scripts and shortcuts
if ($Reset) { $Config.email = "" }
if ($Power) {
    if ($Power -notin @("on", "off")) { Write-Host "-Power must be on or off" -ForegroundColor Red; return }
    $Config.powerOff = ($Power -eq "off")
}

Show-Banner
if ($Config.email -notmatch $EmailRe) {
    Write-Host "  Welcome to Tether." -ForegroundColor Cyan
    Write-Host ""
    $Config.email = Read-Email
    Save-Config
    Show-Settings
} else {
    Write-Host ("  Tether agent for {0}   power {1}   clipboard {2}   discord {3}" -f $Config.email, (OnOff (-not $Config.powerOff)), (OnOff (-not $Config.clipOff)), (OnOff (-not $Config.discordOff))) -ForegroundColor Cyan
    if (Wait-SettingsKey 5) { Show-Settings }
}
Set-ShellIdentity $true
try { Save-Config } catch { Log "Config save warning: $($_.Exception.Message)" }
$Email = $Config.email.ToLower()
$AllowPower = -not $Config.powerOff
$ClipboardSync = -not $Config.clipOff
$DiscordEnabled = -not $Config.discordOff
$AllowApprovals = -not $Config.approvalsOff

# TLS 1.2 for Windows PowerShell 5.1 (.NET Framework)
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

# Processes the panel may never end (ProcessName, lowercase)
$Protected = @("idle", "system", "registry", "memory compression", "smss", "csrss", "wininit", "winlogon",
    "services", "lsass", "svchost", "dwm", "fontdrvhost", "explorer", "sihost", "ctfmon", "powershell", "pwsh")

# ---------------- native helpers & Discord IPC (from cached core DLL) ----------------
$NativeReady = $CoreReady
$DcPipeReady = $CoreReady

# ---------------- now playing (Windows media session, WinRT; Windows PowerShell 5.1 only) ----------------
$MediaReady = $false
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $script:AsTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
    $script:MediaMgr = $null
    $MediaReady = $true
} catch {
    Log "Now playing unavailable in this PowerShell (media buttons still work): $($_.Exception.Message)"
}
function Wait-WinRt($op, [type]$resultType) {
    $task = $script:AsTask.MakeGenericMethod($resultType).Invoke($null, @($op))
    if (-not $task.Wait(3000)) { throw "WinRT call timed out" }
    $task.Result
}
function Get-MediaSession {
    if (-not $MediaReady) { return $null }
    if (-not $script:MediaMgr) {
        $script:MediaMgr = Wait-WinRt ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
    }
    $script:MediaMgr.GetCurrentSession()
}

# ---------------- notification database reader (uses Windows' built-in winsqlite3.dll) ----------------
$WpnPath = Join-Path $env:LOCALAPPDATA "Microsoft\Windows\Notifications\wpndatabase.db"
$NotifReady = $false
if ($Notifications -and $CoreReady) {
    try {
        if (Test-Path $WpnPath) {
            $script:LastNotifId = $script:T_Wpn::MaxId($WpnPath)
            $NotifReady = $true
            Log "Notification reader ready (last id $script:LastNotifId)"
        } else {
            Log "Notification database not found; notifications disabled"
        }
    } catch {
        Log "Notification reader unavailable: $($_.Exception.Message)"
    }
}

function Get-AppName([string]$primary) {
    # "com.squirrel.Discord.Discord" -> Discord, "MSTeams_8wekyb3d8bbwe!MSTeams" -> MSTeams
    $s = ($primary -split '!')[0]
    $s = ($s -split '_')[0]
    $s = ($s -split '\.')[-1]
    if ($s) { return $s } elseif ($primary) { return $primary } else { return "App" }
}

function Read-Notifications {
    if (-not $NotifReady) { return @() }
    try { $rows = $script:T_Wpn::Since($WpnPath, $script:LastNotifId) }
    catch { Log "Notification DB read failed: $($_.Exception.Message)"; return @() }
    $out = @()
    foreach ($r in $rows) {
        if ($r.Id -gt $script:LastNotifId) { $script:LastNotifId = $r.Id }
        try {
            $xml = [xml]$r.Payload
            $texts = @($xml.GetElementsByTagName("text") | ForEach-Object { $_.InnerText.Trim() } | Where-Object { $_ })
        } catch { $texts = @() }
        if ($texts.Count -eq 0) { continue }
        $out += [pscustomobject]@{
            type  = "notif"
            app   = Get-AppName $r.App
            title = $texts[0]
            body  = ($texts | Select-Object -Skip 1) -join "`n"
        }
    }
    return $out
}

# ---------------- system info ----------------
$OsCaption = "Windows"
try {
    $cv = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion" -ErrorAction Stop
    if ($cv.ProductName) {
        $OsCaption = [string]$cv.ProductName
        if ($cv.CurrentBuildNumber -and [int]$cv.CurrentBuildNumber -ge 22000) {
            $OsCaption = $OsCaption -replace '^Windows 10\b', 'Windows 11'
        }
        if ($OsCaption -notmatch '^Microsoft\b') { $OsCaption = "Microsoft $OsCaption" }
    }
} catch {}

# IPv4 address of the adapter that holds the default route (the one the PC uses to reach the internet)
function Get-LocalIp {
    try {
        $sock = New-Object Net.Sockets.Socket([Net.Sockets.AddressFamily]::InterNetwork, [Net.Sockets.SocketType]::Dgram, [Net.Sockets.ProtocolType]::Udp)
        try {
            $sock.Connect("1.1.1.1", 53)
            $ip = ([Net.IPEndPoint]$sock.LocalEndPoint).Address.ToString()
            if ($ip -and $ip -notlike "169.254.*" -and $ip -ne "0.0.0.0") { return $ip }
        } finally { $sock.Dispose() }
    } catch {}
    try {
        foreach ($n in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
            if ($n.OperationalStatus -ne "Up" -or $n.NetworkInterfaceType -eq "Loopback" -or $n.NetworkInterfaceType -eq "Tunnel") { continue }
            $props = $n.GetIPProperties()
            $hasGw = $false
            foreach ($gw in $props.GatewayAddresses) {
                if ($gw.Address.AddressFamily -eq "InterNetwork" -and $gw.Address.ToString() -ne "0.0.0.0") { $hasGw = $true; break }
            }
            if (-not $hasGw) { continue }
            foreach ($ua in $props.UnicastAddresses) {
                if ($ua.Address.AddressFamily -eq "InterNetwork") {
                    $s = $ua.Address.ToString()
                    if ($s -notlike "169.254.*") { return $s }
                }
            }
        }
    } catch {}
    try {
        return [string]([Net.Dns]::GetHostAddresses($env:COMPUTERNAME) |
            Where-Object { $_.AddressFamily -eq "InterNetwork" -and -not $_.ToString().StartsWith("169.254") } | Select-Object -First 1)
    } catch { return "" }
}

# nvidia-smi ships with the NVIDIA driver; other GPUs simply report nothing.
$NvSmi = $null
foreach ($p in @("nvidia-smi.exe", "$env:SystemRoot\System32\nvidia-smi.exe", "$env:ProgramFiles\NVIDIA Corporation\NVSMI\nvidia-smi.exe")) {
    $cmd = Get-Command $p -ErrorAction SilentlyContinue
    if ($cmd) { $NvSmi = $cmd.Source; break }
}
if ($NvSmi) { Log "GPU stats from $NvSmi" }

function Get-DefaultBrowser {
    $prog = ""; $exe = ""
    if ($NativeReady) {
        try {
            $parts = ($script:T_Native::DefaultBrowser()) -split '\|', 2
            if ($parts.Length -ge 1) { $prog = [string]$parts[0] }
            if ($parts.Length -ge 2) { $exe  = [string]$parts[1] }
        } catch {}
    }
    if (-not $prog -or -not $exe) {
        foreach ($scheme in @("https", "http")) {
            if (-not $prog) {
                foreach ($sub in @("UserChoiceLatest\ProgId", "UserChoice")) {
                    try {
                        $v = (Get-ItemProperty "HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\$scheme\$sub" -ErrorAction SilentlyContinue).ProgId
                        if ($v) { $prog = [string]$v; break }
                    } catch {}
                }
            }
        }
        if (-not $exe -and $prog) {
            foreach ($root in @("HKCU:\SOFTWARE\Classes\$prog\shell\open\command", "HKLM:\SOFTWARE\Classes\$prog\shell\open\command")) {
                try {
                    $cmd = (Get-ItemProperty $root -ErrorAction SilentlyContinue).'(default)'
                    if ($cmd) {
                        $m = [regex]::Match([string]$cmd, '^"([^"]+)"|^(\S+)')
                        $cand = if ($m.Groups[1].Value) { $m.Groups[1].Value } else { $m.Groups[2].Value }
                        if ($cand) { $exe = [Environment]::ExpandEnvironmentVariables($cand); break }
                    }
                } catch {}
            }
        }
    }
    if ($exe) { $exe = $exe.Trim().Trim('"') }
    $lbl = "Browser"
    $hint = ($exe + " " + $prog).ToLower()
    if     ($hint -match 'chrome')  { $lbl = "Chrome" }
    elseif ($hint -match 'msedge|edge') { $lbl = "Edge" }
    elseif ($hint -match 'firefox') { $lbl = "Firefox" }
    elseif ($hint -match 'brave')   { $lbl = "Brave" }
    elseif ($hint -match 'opera')   { $lbl = "Opera" }
    elseif ($hint -match 'vivaldi') { $lbl = "Vivaldi" }
    elseif ($hint -match '\barc\b') { $lbl = "Arc" }
    elseif ($hint -match '\bzen\b') { $lbl = "Zen" }
    elseif ($exe) { try { $lbl = (Get-Item $exe -ErrorAction SilentlyContinue).BaseName } catch {} }
    [pscustomobject]@{ exe = $exe; label = $lbl }
}

function Get-Hello {
    [pscustomobject]@{
        type = "hello"
        info = [pscustomobject]@{
            host    = $env:COMPUTERNAME
            os      = $OsCaption
            user    = $env:USERNAME
            ip      = Get-LocalIp
            power   = $AllowPower
            caps    = [pscustomobject]@{ media = $MediaReady; audio = $NativeReady; clip = ($ClipboardSync -and $NativeReady); discord = ($DiscordEnabled -and $DcPipeReady -and [bool]$script:DcClientId); teams = ($script:T_Teams -ne $null) }
            actions = @($script:Actions | ForEach-Object {
                $o = [pscustomobject]@{ id = $_.id; label = $_.label }
                if ($_.kind -eq "site" -and $_.url) {
                    $o | Add-Member -NotePropertyName kind -NotePropertyValue "site"
                    $o | Add-Member -NotePropertyName url  -NotePropertyValue $_.url
                }
                $o
            })
        }
    }
}

$script:CpuPrev = @{}
$script:LastSample = $null
$script:NetPrev = $null
$script:Pinger = $null
try { $script:Pinger = New-Object System.Net.NetworkInformation.Ping } catch {}
$script:PingTask = $null
$script:LastPing = $null
$NCpu = [Environment]::ProcessorCount

function Get-PingMs {
    if (-not $script:Pinger) { return $null }
    try {
        if (-not $script:PingTask) {
            $script:PingTask = $script:Pinger.SendPingAsync("1.1.1.1", 800)
            [void]$script:PingTask.Wait(150)
        }
        if ($script:PingTask.IsCompleted) {
            try {
                if ($script:PingTask.Status -eq [Threading.Tasks.TaskStatus]::RanToCompletion) {
                    $r = $script:PingTask.Result
                    $script:LastPing = if ($r.Status -eq "Success") { [int]$r.RoundtripTime } else { -1 }
                } else {
                    $script:LastPing = -1
                }
            } catch {
                $script:LastPing = -1
            }
            $script:PingTask = $script:Pinger.SendPingAsync("1.1.1.1", 800)
        }
    } catch {}
    return $script:LastPing
}

function Get-NetBytes {
    $rx = [long]0; $tx = [long]0
    foreach ($n in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        if ($n.OperationalStatus -ne "Up" -or $n.NetworkInterfaceType -eq "Loopback" -or $n.NetworkInterfaceType -eq "Tunnel") { continue }
        try { $s = $n.GetIPStatistics(); $rx += $s.BytesReceived; $tx += $s.BytesSent } catch {}
    }
    @($rx, $tx)
}

function Get-Gpu {
    if (-not $NvSmi) { return $null }
    try {
        $line = & $NvSmi --query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1
        if (-not $line) { return $null }
        $f = $line -split ",\s*"
        [pscustomobject]@{ name = $f[0]; load = [double]$f[1]; temp = [double]$f[2]; memUsed = [double]$f[3]; memTotal = [double]$f[4] }
    } catch { return $null }
}

function Get-Stats {
    $now = [DateTime]::UtcNow
    $elapsed = 0
    if ($script:LastSample) { $elapsed = ($now - $script:LastSample).TotalSeconds }
    $script:LastSample = $now

    $ppids = @{}
    if ($CoreReady) {
        $pairs = $script:T_Sys::ParentPairs()
        for ($i = 0; $i -lt ($pairs.Length - 1); $i += 2) { $ppids[$pairs[$i]] = $pairs[$i + 1] }
    }
    $next = @{}
    $procs = foreach ($p in Get-Process) {
        if ($p.Id -eq 0) { continue }
        $cpuSec = 0.0
        try { $t = $p.TotalProcessorTime; if ($t) { $cpuSec = $t.TotalSeconds } } catch {}
        $next[$p.Id] = $cpuSec
        $pct = 0.0
        if ($elapsed -gt 0 -and $script:CpuPrev.ContainsKey($p.Id)) {
            $pct = [math]::Max(0, ($cpuSec - $script:CpuPrev[$p.Id]) / ($elapsed * $NCpu) * 100)
        }
        $title = ""
        try {
            $wt = [string]$p.MainWindowTitle
            if ($wt) { $title = if ($wt.Length -gt 60) { $wt.Substring(0, 60) } else { $wt } }
        } catch {}
        $pp = if ($ppids.ContainsKey($p.Id)) { [int]$ppids[$p.Id] } else { 0 }
        [pscustomobject]@{
            pid   = $p.Id
            ppid  = $pp
            name  = $p.ProcessName
            title = $title
            cpu   = [math]::Round($pct, 1)
            mem   = [math]::Round($p.WorkingSet64 / 1MB, 1)
        }
    }
    $script:CpuPrev = $next

    $cpu = if ($CoreReady) { $script:T_Sys::CpuPercent() } else { 0 }

    $totalGB = 1.0; $usedGB = 0.0
    if ($CoreReady) {
        $rb = $script:T_Sys::RamBytes()
        if ($rb[0] -gt 0) {
            $totalGB = [double]$rb[0] / 1GB
            $usedGB  = ([double]$rb[0] - [double]$rb[1]) / 1GB
        }
    }
    $uptime = if ($CoreReady) { $script:T_Sys::UptimeSec() } else { 0 }

    # network speed: bytes since the last sample
    $net = $null
    $nb = Get-NetBytes
    if ($script:NetPrev -and $elapsed -gt 0) {
        $net = [pscustomobject]@{
            down = [math]::Max(0, [math]::Round(($nb[0] - $script:NetPrev[0]) / $elapsed))
            up   = [math]::Max(0, [math]::Round(($nb[1] - $script:NetPrev[1]) / $elapsed))
        }
    }
    $script:NetPrev = $nb

    $disks = @()
    try {
        $disks = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq "Fixed" -and $_.IsReady -and $_.TotalSize -gt 0 } | ForEach-Object {
            [pscustomobject]@{
                name  = $_.Name.TrimEnd('\')
                label = [string]$_.VolumeLabel
                used  = [math]::Round(($_.TotalSize - $_.TotalFreeSpace) / 1GB, 1)
                total = [math]::Round($_.TotalSize / 1GB, 1)
            }
        })
    } catch {}

    [pscustomobject]@{
        type   = "stats"
        cpu    = [math]::Min(100, $cpu)
        ram    = [pscustomobject]@{ percent = [math]::Round($usedGB / $totalGB * 100, 1); used = [math]::Round($usedGB, 2); total = [math]::Round($totalGB, 2) }
        uptime = $uptime
        net    = $net
        ping   = Get-PingMs
        gpu    = Get-Gpu
        disks  = $disks
        procs  = @($procs)
    }
}

# ---------------- media and volume ----------------
function Get-MediaState {
    $np = $null
    if ($MediaReady) {
        try {
            $s = Get-MediaSession
            if ($s) {
                $p  = Wait-WinRt ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
                $pb = $s.GetPlaybackInfo()
                $tl = $s.GetTimelineProperties()
                $playing = ($pb.PlaybackStatus.ToString() -eq "Playing")
                $dur = ($tl.EndTime - $tl.StartTime).TotalSeconds
                $pos = $tl.Position.TotalSeconds
                if ($playing -and $tl.LastUpdatedTime.Year -gt 2000) { $pos += ([DateTimeOffset]::Now - $tl.LastUpdatedTime).TotalSeconds }
                if ($dur -gt 0) { $pos = [math]::Min([math]::Max(0, $pos), $dur) } else { $pos = 0; $dur = 0 }
                if ($p.Title -or $p.Artist) {
                    $np = [pscustomobject]@{
                        title = [string]$p.Title; artist = [string]$p.Artist; album = [string]$p.AlbumTitle
                        app = Get-AppName ($s.SourceAppUserModelId -replace '\.exe$', '')
                        playing = $playing; pos = [math]::Round($pos, 1); dur = [math]::Round($dur, 1)
                    }
                }
            }
        } catch { $script:MediaMgr = $null }
    }
    $vol = $null; $mute = $null; $mic = $null
    if ($NativeReady) {
        try { $vol = $script:T_Native::GetVolume(); $mute = $script:T_Native::GetMute(0) } catch {}
        try { $mic = $script:T_Native::GetMute(1) } catch {}
    }
    [pscustomobject]@{ type = "media"; np = $np; vol = $vol; mute = $mute; mic = $mic }
}

function Invoke-Media([string]$action, $value) {
    # seek: jump to $value seconds into the track (media session only; media keys can't seek)
    if ($action -eq "seek") {
        if (-not $MediaReady) { return @($false, "Seeking needs Windows PowerShell 5.1 on the PC") }
        try {
            $s = Get-MediaSession
            if (-not $s) { return @($false, "Nothing is playing") }
            $tl = $s.GetTimelineProperties()
            $ticks = [long](($tl.StartTime.TotalSeconds + [math]::Max(0, [double]$value)) * 10000000)
            if (Wait-WinRt ($s.TryChangePlaybackPositionAsync($ticks)) ([bool])) { return @($true, "") }
            return @($false, "This app doesn't allow seeking")
        } catch { $script:MediaMgr = $null; return @($false, "Seek failed: $($_.Exception.Message)") }
    }
    if ($MediaReady) {
        try {
            $s = Get-MediaSession
            if ($s) {
                $op = switch ($action) { "toggle" { $s.TryTogglePlayPauseAsync() } "next" { $s.TrySkipNextAsync() } "prev" { $s.TrySkipPreviousAsync() } }
                if ($op -and (Wait-WinRt $op ([bool]))) { return @($true, "") }
            }
        } catch { $script:MediaMgr = $null }
    }
    # fall back to the keyboard media keys (works in any PowerShell and with most players)
    if ($NativeReady) {
        $vk = switch ($action) { "toggle" { 0xB3 } "next" { 0xB0 } "prev" { 0xB1 } default { 0 } }
        if ($vk) { $script:T_Native::MediaKey([byte]$vk); return @($true, "") }
    }
    return @($false, "Media controls aren't available on this PC")
}

function Invoke-Audio([string]$what, $value) {
    if (-not $NativeReady) { return @($false, "Volume control isn't available on this PC") }
    try {
        switch ($what) {
            "volume"  { $script:T_Native::SetVolume([int]$value); if ([int]$value -gt 0 -and $script:T_Native::GetMute(0)) { $script:T_Native::SetMute(0, $false) } }
            "mute"    { $script:T_Native::SetMute(0, [bool]$value) }
            "micmute" { $script:T_Native::SetMute(1, [bool]$value) }
        }
        return @($true, "")
    } catch { return @($false, "Audio: $($_.Exception.Message)") }
}

# ---------------- clipboard ----------------
$ClipMax = 100000
function Get-ClipText {
    try { $t = Get-Clipboard -Raw -ErrorAction Stop } catch { return $script:ClipText }
    if ($null -eq $t) { return "" }
    $t = [string]$t
    if ($t.Length -gt $ClipMax) { $t = $t.Substring(0, $ClipMax) }
    return $t
}
$script:ClipText = ""; $script:ClipAt = 0; $script:ClipSeq = 0; $script:ClipDirty = $false
if ($ClipboardSync -and $NativeReady) {
    try {
        $script:ClipSeq = $script:T_Native::GetClipboardSequenceNumber()
        $script:ClipText = Get-ClipText
        $script:ClipAt = NowMs
    } catch {}
}
function Update-Clip {
    if (-not ($ClipboardSync -and $NativeReady)) { return }
    $seq = $script:T_Native::GetClipboardSequenceNumber()
    if ($seq -eq $script:ClipSeq) { return }
    $script:ClipSeq = $seq
    $t = Get-ClipText
    if ($t -cne $script:ClipText) { $script:ClipText = $t; $script:ClipAt = NowMs; $script:ClipDirty = $true }
}
function Set-ClipText([string]$text) {
    if (-not $ClipboardSync) { return @($false, "Clipboard sync is off on this PC") }
    try {
        if ($text.Length -gt $ClipMax) { $text = $text.Substring(0, $ClipMax) }
        Set-Clipboard -Value $text
        return @($true, "Copied to the PC clipboard")
    } catch { return @($false, "Clipboard: $($_.Exception.Message)") }
}

# ---------------- power (on unless turned off with -Power off) ----------------
$script:PowerPending = $null   # @{ kind; at } while a restart / shut down is counting down
function Invoke-Power([string]$action) {
    if ($action -eq "cancel") {
        & shutdown.exe /a 2>$null | Out-Null
        $had = $LASTEXITCODE -eq 0
        $script:PowerPending = $null; $script:PowerDirty = $true
        return @($true, $(if ($had) { "Shut down cancelled" } else { "Nothing to cancel" }), $null)
    }
    if (-not $AllowPower) { return @($false, "Power controls are turned off on this PC (run the agent with -Power on)", $null) }
    switch ($action) {
        "lock"  { return @($true, "Locked", { rundll32.exe user32.dll,LockWorkStation }) }
        "sleep" { return @($true, "Going to sleep", { Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false) }) }
        { $_ -in "restart", "shutdown" } {
            $flag = if ($action -eq "restart") { "/r" } else { "/s" }
            & shutdown.exe $flag /t $ShutdownDelay /c "Requested from Tether" 2>$null | Out-Null
            if ($LASTEXITCODE -ne 0) { return @($false, "Windows refused (another shut down may already be pending)", $null) }
            $script:PowerPending = [pscustomobject]@{ kind = $action; at = (NowMs) + $ShutdownDelay * 1000 }
            $script:PowerDirty = $true
            $verb = if ($action -eq "restart") { "Restarting" } else { "Shutting down" }
            return @($true, "$verb in $ShutdownDelay seconds", $null)
        }
    }
    return @($false, "Unknown power action", $null)
}

# ---------------- Discord Local RPC ----------------
$DcTokenFile = Join-Path $Dir "discord.json"
$script:DcClientId = ""
$script:DcPipe = $null
if ($DcPipeReady) { try { $script:DcPipe = [Activator]::CreateInstance($script:T_Pipe) } catch {} }
$script:DcStage = "off"
$script:DcStatus = ""
$script:DcChannel = $null
$script:DcMembers = [ordered]@{}
$script:DcVoice = $null
$script:DcSubChanId = $null
$script:DcGuildNames = @{}
$script:DcDirty = $false
$script:DcNextSend = [DateTime]::MinValue
$script:DcNextTry = [DateTime]::MinValue
$script:DcNonce = 0
$script:DcTriedRefresh = $false

function Get-DcToken {
    if (-not (Test-Path $DcTokenFile)) { return $null }
    try { return (Get-Content $DcTokenFile -Raw | ConvertFrom-Json) } catch { return $null }
}
function Save-DcToken($tok) {
    try { $tok | ConvertTo-Json | Set-Content -Path $DcTokenFile -Encoding UTF8 } catch {}
}
function Send-DcCmd([string]$cmd, $argsObj = $null, [string]$evt = $null, [string]$nonce = $null) {
    if (-not ($script:DcPipe -and $script:DcPipe.IsOpen)) { return }
    $script:DcNonce++
    if (-not $nonce) { $nonce = "t-$script:DcNonce" }
    $obj = [ordered]@{ cmd = $cmd; nonce = $nonce }
    if ($null -ne $argsObj) { $obj["args"] = $argsObj }
    if ($evt) { $obj["evt"] = $evt }
    $script:DcPipe.Send(1, ($obj | ConvertTo-Json -Depth 8 -Compress))
}
function Send-DcAuth {
    $tok = Get-DcToken
    if ($tok -and $tok.access_token) {
        $script:DcStage = "auth"
        $script:DcStatus = "Connecting to Discord..."
        Send-DcCmd "AUTHENTICATE" @{ access_token = [string]$tok.access_token }
    } else {
        $script:DcStage = "authorize"
        $script:DcStatus = "Click Authorize in Discord"
        Send-DcCmd "AUTHORIZE" @{ client_id = $script:DcClientId; scopes = @("rpc", "rpc.voice.read", "rpc.voice.write") }
    }
    $script:DcDirty = $true
}
function Reset-DcState([string]$status = "") {
    if ($script:DcPipe) { $script:DcPipe.Close() }
    $script:DcStage = "off"
    $script:DcStatus = $status
    $script:DcChannel = $null
    $script:DcMembers.Clear()
    $script:DcVoice = $null
    $script:DcSubChanId = $null
    $script:DcTriedRefresh = $false
    $script:DcDirty = $true
}
function Convert-DcMember($vs, [bool]$speaking = $false) {
    $u = $vs.user
    if (-not $u) { return $null }
    $id = [string]$u.id
    $name = if ($vs.nick) { [string]$vs.nick } elseif ($u.global_name) { [string]$u.global_name } else { [string]$u.username }
    $av = if ($u.avatar) { "https://cdn.discordapp.com/avatars/$id/$($u.avatar).png?size=64" } else { "" }
    $v = $vs.voice_state
    [pscustomobject]@{
        id       = $id
        name     = $name
        avatar   = $av
        mute     = [bool]($v -and $v.mute)
        deaf     = [bool]($v -and $v.deaf)
        selfMute = [bool]($v -and $v.self_mute)
        selfDeaf = [bool]($v -and $v.self_deaf)
        speaking = $speaking
    }
}
function Update-DcChannelSub([string]$newChanId) {
    if ($script:DcSubChanId -and $script:DcSubChanId -ne $newChanId) {
        foreach ($ev in @("VOICE_STATE_CREATE", "VOICE_STATE_UPDATE", "VOICE_STATE_DELETE", "SPEAKING_START", "SPEAKING_STOP")) {
            Send-DcCmd "UNSUBSCRIBE" @{ channel_id = $script:DcSubChanId } $ev
        }
        $script:DcSubChanId = $null
    }
    if ($newChanId -and $script:DcSubChanId -ne $newChanId) {
        foreach ($ev in @("VOICE_STATE_CREATE", "VOICE_STATE_UPDATE", "VOICE_STATE_DELETE", "SPEAKING_START", "SPEAKING_STOP")) {
            Send-DcCmd "SUBSCRIBE" @{ channel_id = $newChanId } $ev
        }
        $script:DcSubChanId = $newChanId
    }
}
function Set-DcVoiceFromData($d) {
    if (-not $d) { return }
    $inDevs = @(); $outDevs = @()
    if ($d.input -and $d.input.available_devices) {
        $inDevs = @($d.input.available_devices | ForEach-Object { [pscustomobject]@{ id = [string]$_.id; name = [string]$_.name } })
    }
    if ($d.output -and $d.output.available_devices) {
        $outDevs = @($d.output.available_devices | ForEach-Object { [pscustomobject]@{ id = [string]$_.id; name = [string]$_.name } })
    }
    $script:DcVoice = [pscustomobject]@{
        mute    = [bool]$d.mute
        deaf    = [bool]$d.deaf
        inVol   = if ($d.input) { [math]::Round([double]$d.input.volume) } else { 100 }
        outVol  = if ($d.output) { [math]::Round([double]$d.output.volume) } else { 100 }
        mode    = if ($d.mode -and $d.mode.type) { [string]$d.mode.type } else { "VOICE_ACTIVITY" }
        ns      = [bool]$d.noise_suppression
        ec      = [bool]$d.echo_cancellation
        agc     = [bool]$d.automatic_gain_control
        inId    = if ($d.input -and $d.input.device_id) { [string]$d.input.device_id } else { "default" }
        outId   = if ($d.output -and $d.output.device_id) { [string]$d.output.device_id } else { "default" }
        inDevs  = $inDevs
        outDevs = $outDevs
    }
    $script:DcDirty = $true
}
function Set-DcChannelFromData($d) {
    if (-not $d -or -not $d.id) {
        Update-DcChannelSub ""
        $script:DcChannel = $null
        $script:DcMembers.Clear()
        $script:DcDirty = $true
        return
    }
    $cid = [string]$d.id
    $gid = if ($d.guild_id) { [string]$d.guild_id } else { "" }
    $gname = if ($gid -and $script:DcGuildNames.ContainsKey($gid)) { $script:DcGuildNames[$gid] } elseif ($gid) { "Voice" } else { "Call" }
    if ($gid -and -not $script:DcGuildNames.ContainsKey($gid)) {
        Send-DcCmd "GET_GUILD" @{ guild_id = $gid } $null ("guild:" + $gid)
    }
    $script:DcChannel = [pscustomobject]@{ id = $cid; name = [string]$d.name; guild = $gname; guildId = $gid }
    $prevSpeaking = @{}
    foreach ($k in $script:DcMembers.Keys) { if ($script:DcMembers[$k].speaking) { $prevSpeaking[$k] = $true } }
    $script:DcMembers.Clear()
    if ($d.voice_states) {
        foreach ($vs in $d.voice_states) {
            $m = Convert-DcMember $vs ([bool]($vs.user -and $prevSpeaking.ContainsKey([string]$vs.user.id)))
            if ($m) { $script:DcMembers[$m.id] = $m }
        }
    }
    Update-DcChannelSub $cid
    $script:DcDirty = $true
}
function Get-DcPayload {
    [pscustomobject]@{
        type      = "discord"
        connected = ($script:DcPipe -and $script:DcPipe.IsOpen)
        authed    = ($script:DcStage -eq "ready")
        status    = $script:DcStatus
        channel   = if ($script:DcChannel) { [pscustomobject]@{ id = $script:DcChannel.id; name = $script:DcChannel.name; guild = $script:DcChannel.guild } } else { $null }
        members   = @($script:DcMembers.Values)
        voice     = $script:DcVoice
    }
}
function Handle-DcFrame($ws, $frame) {
    if ($frame.Op -eq 2) { Reset-DcState "Discord closed connection"; return }
    if ($frame.Op -eq 3) { try { $script:DcPipe.Send(4, $frame.Json) } catch {}; return }
    if ($frame.Op -ne 1) { return }
    try { $msg = $frame.Json | ConvertFrom-Json } catch { return }

    if ($msg.evt -eq "READY") {
        Send-DcAuth
        return
    }
    if ($msg.evt -eq "ERROR") {
        $errMsg = if ($msg.data -and $msg.data.message) { [string]$msg.data.message } else { "Discord RPC error" }
        if ($msg.cmd -eq "AUTHENTICATE") {
            $tok = Get-DcToken
            if ($tok -and $tok.refresh_token -and -not $script:DcTriedRefresh) {
                $script:DcTriedRefresh = $true
                $script:DcStage = "refresh"
                $script:DcStatus = "Refreshing Discord session..."
                Send-Json $ws ([pscustomobject]@{ type = "discord-token"; refreshToken = [string]$tok.refresh_token })
                $script:DcDirty = $true
                return
            }
            if (Test-Path $DcTokenFile) { try { Remove-Item $DcTokenFile -Force } catch {} }
            $script:DcStage = "authorize"
            $script:DcStatus = "Click Authorize in Discord"
            Send-DcCmd "AUTHORIZE" @{ client_id = $script:DcClientId; scopes = @("rpc", "rpc.voice.read", "rpc.voice.write") }
            $script:DcDirty = $true
            return
        }
        if ($msg.cmd -eq "AUTHORIZE") {
            Log "Discord authorization failed: $errMsg"
            Reset-DcState $errMsg
            $script:DcNextTry = (Get-Date).AddSeconds(15)
            return
        }
        Log "Discord RPC $($msg.cmd) error: $errMsg"
        return
    }

    switch ($msg.cmd) {
        "AUTHORIZE" {
            if ($msg.data -and $msg.data.code) {
                $script:DcStatus = "Finishing Discord sign-in..."
                Send-Json $ws ([pscustomobject]@{ type = "discord-token"; code = [string]$msg.data.code; redirectUri = "http://127.0.0.1" })
                $script:DcDirty = $true
            }
        }
        "AUTHENTICATE" {
            $script:DcStage = "ready"
            $script:DcStatus = ""
            Log "Discord RPC ready"
            Send-DcCmd "SUBSCRIBE" $null "VOICE_CHANNEL_SELECT"
            Send-DcCmd "SUBSCRIBE" $null "VOICE_SETTINGS_UPDATE"
            Send-DcCmd "GET_SELECTED_VOICE_CHANNEL"
            Send-DcCmd "GET_VOICE_SETTINGS"
            $script:DcDirty = $true
        }
        "GET_SELECTED_VOICE_CHANNEL" { Set-DcChannelFromData $msg.data }
        "GET_VOICE_SETTINGS"         { Set-DcVoiceFromData $msg.data }
        "SET_VOICE_SETTINGS"         { Set-DcVoiceFromData $msg.data }
        "GET_GUILD" {
            if ($msg.data -and $msg.data.id -and $msg.data.name) {
                $gid = [string]$msg.data.id
                $script:DcGuildNames[$gid] = [string]$msg.data.name
                if ($script:DcChannel -and $script:DcChannel.guildId -eq $gid) {
                    $script:DcChannel.guild = [string]$msg.data.name
                    $script:DcDirty = $true
                }
            }
        }
        "DISPATCH" {
            switch ($msg.evt) {
                "VOICE_CHANNEL_SELECT" { Send-DcCmd "GET_SELECTED_VOICE_CHANNEL" }
                "VOICE_SETTINGS_UPDATE" { Set-DcVoiceFromData $msg.data }
                "VOICE_STATE_CREATE" {
                    $m = Convert-DcMember $msg.data $false
                    if ($m) { $script:DcMembers[$m.id] = $m; $script:DcDirty = $true }
                }
                "VOICE_STATE_UPDATE" {
                    $id = if ($msg.data -and $msg.data.user) { [string]$msg.data.user.id } else { "" }
                    $sp = [bool]($id -and $script:DcMembers.Contains($id) -and $script:DcMembers[$id].speaking)
                    $m = Convert-DcMember $msg.data $sp
                    if ($m) { $script:DcMembers[$m.id] = $m; $script:DcDirty = $true }
                }
                "VOICE_STATE_DELETE" {
                    $id = if ($msg.data -and $msg.data.user) { [string]$msg.data.user.id } else { "" }
                    if ($id -and $script:DcMembers.Contains($id)) { $script:DcMembers.Remove($id); $script:DcDirty = $true }
                }
                "SPEAKING_START" {
                    $id = if ($msg.data -and $msg.data.user_id) { [string]$msg.data.user_id } else { "" }
                    if ($id -and $script:DcMembers.Contains($id) -and -not $script:DcMembers[$id].speaking) {
                        $script:DcMembers[$id].speaking = $true; $script:DcDirty = $true
                    }
                }
                "SPEAKING_STOP" {
                    $id = if ($msg.data -and $msg.data.user_id) { [string]$msg.data.user_id } else { "" }
                    if ($id -and $script:DcMembers.Contains($id) -and $script:DcMembers[$id].speaking) {
                        $script:DcMembers[$id].speaking = $false; $script:DcDirty = $true
                    }
                }
            }
        }
    }
}
function Step-Discord($ws) {
    if (-not ($DiscordEnabled -and $DcPipeReady -and $script:DcClientId)) { return }
    $now = Get-Date
    if (-not $script:DcPipe.IsOpen) {
        if ($script:DcStage -ne "off") { Reset-DcState "Discord isn't running" }
        if ($now -ge $script:DcNextTry) {
            $script:DcNextTry = $now.AddSeconds(5)
            try {
                if ($script:DcPipe.Open()) {
                    $script:DcStage = "handshake"
                    $script:DcStatus = "Connecting to Discord..."
                    $script:DcPipe.Send(0, (@{ v = 1; client_id = $script:DcClientId } | ConvertTo-Json -Compress))
                    $script:DcDirty = $true
                } elseif (-not $script:DcStatus) {
                    $script:DcStatus = "Open Discord on this PC"
                    $script:DcDirty = $true
                }
            } catch {
                Reset-DcState "Open Discord on this PC"
            }
        }
    } else {
        for ($i = 0; $i -lt 20; $i++) {
            try {
                $f = $script:DcPipe.ReadNonBlocking()
            } catch {
                Reset-DcState "Discord disconnected"
                break
            }
            if (-not $f) { break }
            Handle-DcFrame $ws $f
        }
    }
    if ($script:Watching -and $script:DcDirty -and $now -ge $script:DcNextSend) {
        Send-Json $ws (Get-DcPayload)
        $script:DcDirty = $false
        $script:DcNextSend = $now.AddMilliseconds(120)
    }
}
function Invoke-Discord($m) {
    if (-not ($DiscordEnabled -and $DcPipeReady -and $script:DcClientId)) { return @($false, "Discord isn't enabled on this PC") }
    $act = [string]$m.action
    if ($act -eq "reconnect") {
        $script:DcNextTry = [DateTime]::MinValue
        Reset-DcState "Reconnecting to Discord..."
        return @($true, "")
    }
    if ($script:DcStage -ne "ready" -or -not ($script:DcPipe -and $script:DcPipe.IsOpen)) {
        return @($false, "Discord isn't connected")
    }
    try {
        switch ($act) {
            "mute"       { Send-DcCmd "SET_VOICE_SETTINGS" @{ mute = [bool]$m.on } }
            "deaf"       { Send-DcCmd "SET_VOICE_SETTINGS" @{ deaf = [bool]$m.on } }
            "invol"      { Send-DcCmd "SET_VOICE_SETTINGS" @{ input = @{ volume = [math]::Max(0, [math]::Min(100, [int]$m.value)) } } }
            "outvol"     { Send-DcCmd "SET_VOICE_SETTINGS" @{ output = @{ volume = [math]::Max(0, [math]::Min(200, [int]$m.value)) } } }
            "mode"       { Send-DcCmd "SET_VOICE_SETTINGS" @{ mode = @{ type = [string]$m.text } } }
            "ns"         { Send-DcCmd "SET_VOICE_SETTINGS" @{ noise_suppression = [bool]$m.on } }
            "ec"         { Send-DcCmd "SET_VOICE_SETTINGS" @{ echo_cancellation = [bool]$m.on } }
            "agc"        { Send-DcCmd "SET_VOICE_SETTINGS" @{ automatic_gain_control = [bool]$m.on } }
            "indev"      { Send-DcCmd "SET_VOICE_SETTINGS" @{ input = @{ device_id = [string]$m.text } } }
            "outdev"     { Send-DcCmd "SET_VOICE_SETTINGS" @{ output = @{ device_id = [string]$m.text } } }
            "disconnect" { Send-DcCmd "SELECT_VOICE_CHANNEL" @{ channel_id = $null } }
            default      { return @($false, "Unknown Discord action") }
        }
        return @($true, "")
    } catch {
        return @($false, "Discord: $($_.Exception.Message)")
    }
}
# ---------------- Microsoft Teams call monitor & controls ----------------
$script:TeamsState    = "idle"
$script:TeamsRunning  = $false
$script:TeamsTitle    = ""
$script:TeamsCaller   = ""
$script:TeamsMuted    = $false
$script:TeamsCam      = $false
$script:TeamsHand     = $false
$script:TeamsSince    = 0
$script:TeamsRingUntil = [DateTime]::MinValue
$script:TeamsRingCaller = ""
$script:TeamsLastKey  = ""
$script:TeamsNextPoll = [DateTime]::MinValue
$script:TeamsDirty    = $true

function Get-TeamsPayload {
    $sysM = $null
    if ($NativeReady) { try { $sysM = $script:T_Native::GetMute(1) } catch {} }
    [pscustomobject]@{
        type    = "teams"
        running = $script:TeamsRunning
        state   = $script:TeamsState
        title   = $script:TeamsTitle
        caller  = $script:TeamsCaller
        muted   = $script:TeamsMuted
        cam     = $script:TeamsCam
        hand    = $script:TeamsHand
        sysMute = $sysM
        since   = $script:TeamsSince
    }
}

function Note-TeamsNotif($n) {
    if ($n.app -notmatch 'Teams') { return }
    $txt = ($n.title + " " + $n.body).Trim()
    if ($txt -match 'calling|incoming call|ringing|video call|audio call') {
        $script:TeamsRingCaller = $n.title
        $script:TeamsRingUntil = (Get-Date).AddSeconds(35)
        $script:TeamsNextPoll = [DateTime]::MinValue
        $script:TeamsDirty = $true
    }
}

function Step-Teams($ws) {
    if (-not $script:T_Teams) { return }
    $now = Get-Date
    if ($now -ge $script:TeamsNextPoll -or $script:TeamsDirty) {
        $p = $script:T_Teams::Probe()
        $script:TeamsRunning = [bool]$p.Running
        $newState = "idle"
        if ($p.InCall) {
            $newState = "inCall"
            $script:TeamsRingUntil = [DateTime]::MinValue
            $script:TeamsRingCaller = ""
            if (-not $script:TeamsSince) { $script:TeamsSince = NowMs }
        } elseif ($p.Ringing -or ($now -lt $script:TeamsRingUntil -and $p.Running)) {
            $newState = "ringing"
            $script:TeamsSince = 0
        } else {
            $script:TeamsSince = 0
            $script:TeamsMuted = $false
            $script:TeamsCam   = $false
            $script:TeamsHand  = $false
        }
        $script:TeamsPrevLog = if ($script:TeamsPrevLog) { $script:TeamsPrevLog } else { "idle" }
        $script:TeamsState  = $newState
        if ($p.InCall) {
            if ($p.UiMuted -ge 0) { $script:TeamsMuted = ($p.UiMuted -eq 1) }
            if ($p.UiCam -ge 0)   { $script:TeamsCam   = ($p.UiCam -eq 1) }
            if ($p.UiHand -ge 0)  { $script:TeamsHand  = ($p.UiHand -eq 1) }
        }
        if ($newState -cne $script:TeamsPrevLog) {
            $script:TeamsPrevLog = $newState
            Log "Teams: $newState $(if ($p.Title) { '(' + $p.Title + ')' } else { '' })"
        }
        $script:TeamsTitle  = [string]$p.Title
        $script:TeamsCaller = if ($p.Caller) { [string]$p.Caller } else { $script:TeamsRingCaller }
        $interval = if ($newState -ne "idle" -or $script:Watching) { 600 } else { 1500 }
        $script:TeamsNextPoll = $now.AddMilliseconds($interval)
        $sysM = $null
        if ($NativeReady) { try { $sysM = $script:T_Native::GetMute(1) } catch {} }
        $key = "$($script:TeamsRunning)|$($script:TeamsState)|$($script:TeamsTitle)|$($script:TeamsCaller)|$($script:TeamsMuted)|$($script:TeamsCam)|$($script:TeamsHand)|$sysM"
        if ($script:TeamsDirty -or $key -cne $script:TeamsLastKey) {
            $script:TeamsLastKey = $key
            $script:TeamsDirty = $false
            Send-Json $ws (Get-TeamsPayload)
        }
    }
}

function Invoke-Teams($m, $ws) {
    if (-not $script:T_Teams) { return @($false, "Teams helper unavailable on this PC") }
    $act = [string]$m.action
    switch ($act) {
        "mute" {
            $want = if ($null -ne $m.on) { $(if ([bool]$m.on) { 1 } else { 0 }) } else { -1 }
            if ($script:T_Teams::InvokeControl("mute", $want, 0x4D)) {
                $script:TeamsMuted = if ($want -ge 0) { $want -eq 1 } else { -not $script:TeamsMuted }
            } else { return @($false, "Open Teams call window first") }
        }
        "cam" {
            $want = if ($null -ne $m.on) { $(if ([bool]$m.on) { 1 } else { 0 }) } else { -1 }
            if ($script:T_Teams::InvokeControl("cam", $want, 0x4F)) {
                $script:TeamsCam = if ($want -ge 0) { $want -eq 1 } else { -not $script:TeamsCam }
            } else { return @($false, "Open Teams call window first") }
        }
        "share"        { if (-not $script:T_Teams::InvokeControl("share", -1, 0x45)) { return @($false, "Open Teams call window first") } }
        "hand" {
            $want = if ($null -ne $m.on) { $(if ([bool]$m.on) { 1 } else { 0 }) } else { -1 }
            if ($script:T_Teams::InvokeControl("hand", $want, 0x4B)) {
                $script:TeamsHand = if ($want -ge 0) { $want -eq 1 } else { -not $script:TeamsHand }
            } else { return @($false, "Open Teams call window first") }
        }
        "leave"        { if (-not $script:T_Teams::LeaveCall()) { return @($false, "Teams call window not found") }; $script:TeamsRingUntil = [DateTime]::MinValue; $script:TeamsNextPoll = [DateTime]::MinValue }
        "accept-audio" { [void]$script:T_Teams::SendAction(0x53); $script:TeamsRingUntil = [DateTime]::MinValue; $script:TeamsNextPoll = [DateTime]::MinValue }
        "accept-video" { [void]$script:T_Teams::SendAction(0x41); $script:TeamsRingUntil = [DateTime]::MinValue; $script:TeamsNextPoll = [DateTime]::MinValue }
        "decline"      { [void]$script:T_Teams::SendAction(0x44); $script:TeamsRingUntil = [DateTime]::MinValue; $script:TeamsNextPoll = [DateTime]::MinValue }
        "dismiss"      { $script:TeamsRingUntil = [DateTime]::MinValue; $script:TeamsRingCaller = "" }
        "sysmute"      { if ($NativeReady) { $cur = $script:T_Native::GetMute(1); $script:T_Native::SetMute(1, -not $cur); Request-MediaUpdate 100 } else { return @($false, "Audio control unavailable") } }
        "focus"        { if (-not $script:T_Teams::FocusWindow()) { return @($false, "Teams window not found") } }
        default        { return @($false, "Unknown Teams action") }
    }
    $script:TeamsDirty = $true
    Step-Teams $ws
    return @($true, "")
}

# ---------------- commands ----------------
# Waits up to ~5 s for the launched app's window (a new taskbar window, or the started process's own
# window) and brings it to the front. Apps that reuse a window they already had activate themselves,
# which UnlockForeground allows.
function Show-Launched($before, $proc) {
    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 150
        $h = [IntPtr]::Zero
        try { if ($proc -and -not $proc.HasExited) { $proc.Refresh(); $h = $proc.MainWindowHandle } } catch {}
        if ($h -eq [IntPtr]::Zero) {
            $h = $script:T_Native::TopWindows() | Where-Object { $before -notcontains $_ } | Select-Object -First 1
        }
        if ($h -and $h -ne [IntPtr]::Zero) {
            Start-Sleep -Milliseconds 120   # let the window finish appearing
            [void]$script:T_Native::Focus($h)
            return
        }
    }
}

function Find-AppExe([string[]]$exeNames, [string[]]$extraPaths) {
    foreach ($en in $exeNames) {
        foreach ($rk in @(
            "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$en",
            "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$en"
        )) {
            try {
                $v = (Get-ItemProperty $rk -ErrorAction SilentlyContinue).'(default)'
                if ($v) {
                    $p = [Environment]::ExpandEnvironmentVariables(([string]$v).Trim().Trim('"'))
                    if ($p -and (Test-Path $p)) { return $p }
                }
            } catch {}
        }
    }
    foreach ($ep in $extraPaths) {
        if ($ep -and (Test-Path $ep)) { return $ep }
    }
    return ""
}

function Open-AppsFolderMatch([string[]]$patterns) {
    try {
        $shell = New-Object -ComObject Shell.Application
        $folder = $shell.NameSpace("shell:AppsFolder")
        if (-not $folder) { return $false }
        foreach ($pat in $patterns) {
            foreach ($it in $folder.Items()) {
                $nm = [string]$it.Name
                $pt = [string]$it.Path
                if ($nm -like $pat -or $pt -like $pat) {
                    $it.InvokeVerb("open")
                    return $true
                }
            }
        }
    } catch {}
    return $false
}

function Open-BrowserUrl([string]$url, $before) {
    if ($url -notmatch '^https?://') { throw "Invalid website URL" }
    $b = Get-DefaultBrowser
    $procName = if ($b.exe) { [System.IO.Path]::GetFileNameWithoutExtension($b.exe) } else { "" }
    $wasOpen = $false
    if ($NativeReady -and $procName) { $wasOpen = $script:T_Native::FocusProcessWindow($procName) }
    $arg = '"' + ($url -replace '"', '%22') + '"'
    if ($b.exe -and (Test-Path $b.exe)) {
        $proc = Start-Process -FilePath $b.exe -ArgumentList $arg -PassThru
    } else {
        $proc = Start-Process -FilePath $url -PassThru
    }
    if ($NativeReady) {
        if ($wasOpen -and $procName) {
            Start-Sleep -Milliseconds 120
            [void]$script:T_Native::FocusProcessWindow($procName)
        } else {
            Show-Launched $before $proc
        }
    }
    return $b.label
}

function Open-DesktopApp([string]$app, $before) {
    switch ($app) {
        "chrome" {
            if ($NativeReady -and $script:T_Native::FocusProcessWindow("chrome")) { return @($true, "Focused Chrome") }
            $exe = Find-AppExe @("chrome.exe") @(
                "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
                "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
                "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
            )
            $proc = if ($exe) { Start-Process -FilePath $exe -PassThru } else { Start-Process -FilePath "chrome.exe" -PassThru }
            if ($NativeReady) { Show-Launched $before $proc }
            return @($true, "Launched Chrome")
        }
        "edge" {
            if ($NativeReady -and $script:T_Native::FocusProcessWindow("msedge")) { return @($true, "Focused Edge") }
            $exe = Find-AppExe @("msedge.exe") @(
                "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
                "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
                "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
            )
            $proc = if ($exe) { Start-Process -FilePath $exe -PassThru } else { Start-Process -FilePath "microsoft-edge:" -PassThru }
            if ($NativeReady) { Show-Launched $before $proc }
            return @($true, "Launched Edge")
        }
        "discord" {
            if ($NativeReady -and $script:T_Native::FocusProcessWindow("Discord")) { return @($true, "Focused Discord") }
            $upd = "$env:LOCALAPPDATA\Discord\Update.exe"
            if (Test-Path $upd) {
                $proc = Start-Process -FilePath $upd -ArgumentList "--processStart", "Discord.exe" -PassThru
            } else {
                $exe = Get-ChildItem -Path "$env:LOCALAPPDATA\Discord\app-*\Discord.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
                if ($exe) { $proc = Start-Process -FilePath $exe.FullName -PassThru }
                elseif (-not (Open-AppsFolderMatch @("*Discord*"))) { $proc = Start-Process -FilePath "discord:" -PassThru }
            }
            if ($NativeReady) { Show-Launched $before $proc }
            return @($true, "Launched Discord")
        }
        "teams" {
            foreach ($pn in @("ms-teams", "Teams")) {
                if ($NativeReady -and $script:T_Native::FocusProcessWindow($pn)) { return @($true, "Focused Teams") }
            }
            $newExe = "$env:LOCALAPPDATA\Microsoft\WindowsApps\ms-teams.exe"
            $clsUpd = "$env:LOCALAPPDATA\Microsoft\Teams\Update.exe"
            if (Open-AppsFolderMatch @("*MSTeams*", "Microsoft Teams*")) {
                $proc = $null
            } elseif (Test-Path $newExe) {
                $proc = Start-Process -FilePath $newExe -PassThru
            } elseif (Test-Path $clsUpd) {
                $proc = Start-Process -FilePath $clsUpd -ArgumentList "--processStart", "Teams.exe" -PassThru
            } else {
                $proc = Start-Process -FilePath "msteams:" -PassThru
            }
            if ($NativeReady) { Show-Launched $before $proc }
            return @($true, "Launched Teams")
        }
        "outlook" {
            foreach ($pn in @("olk", "OUTLOOK")) {
                if ($NativeReady -and $script:T_Native::FocusProcessWindow($pn)) { return @($true, "Focused Outlook") }
            }
            $exe = Find-AppExe @("OUTLOOK.EXE", "olk.exe") @(
                "$env:LOCALAPPDATA\Microsoft\WindowsApps\olk.exe",
                "$env:ProgramFiles\Microsoft Office\root\Office16\OUTLOOK.EXE",
                "${env:ProgramFiles(x86)}\Microsoft Office\root\Office16\OUTLOOK.EXE"
            )
            if ($exe) {
                $proc = Start-Process -FilePath $exe -PassThru
            } elseif (Open-AppsFolderMatch @("*Outlook*")) {
                $proc = $null
            } else {
                $proc = Start-Process -FilePath "ms-outlook:" -PassThru
            }
            if ($NativeReady) { Show-Launched $before $proc }
            return @($true, "Launched Outlook")
        }
        default {
            return @($false, "Unknown app '$app'")
        }
    }
}

function Invoke-ActionsSet([string]$jsonText, $ws) {
    try {
        if (-not $jsonText) { return @($false, "Missing actions payload") }
        $raw = $jsonText | ConvertFrom-Json
        if ($raw -is [string] -and $raw -eq "reset") {
            $Config.actions = $null
            $script:Actions = @($DefaultActions)
        } else {
            $parsed = ConvertTo-ActionList $raw
            $Config.actions = @($parsed | ForEach-Object {
                $o = [pscustomobject]@{ id = $_.id; label = $_.label }
                if ($_.kind -eq "site" -and $_.url) {
                    $o | Add-Member -NotePropertyName kind -NotePropertyValue "site"
                    $o | Add-Member -NotePropertyName url  -NotePropertyValue $_.url
                }
                $o
            })
            $script:Actions = @($parsed)
        }
        Save-Config
        if ($ws) { Send-Json $ws (Get-Hello) }
        return @($true, "Saved $($script:Actions.Count) buttons")
    } catch {
        return @($false, "Save buttons failed: $($_.Exception.Message)")
    }
}

function Invoke-Launch([string]$id, [string]$urlArg = "", [string]$labelArg = "") {
    $a = $script:Actions | Where-Object { $_.id -eq $id } | Select-Object -First 1
    if (-not $a -and $PresetCatalog.ContainsKey($id)) { $a = $PresetCatalog[$id] }
    if (-not $a -and $urlArg -and $urlArg -match '^https?://') {
        $a = @{ id = $id; label = $(if ($labelArg) { $labelArg } else { "Website" }); kind = "site"; url = $urlArg }
    }
    if (-not $a) { return @($false, "Unknown action '$id'") }
    $lbl = [string]$a.label
    try {
        $before = @(); $proc = $null
        if ($NativeReady) { $before = $script:T_Native::TopWindows(); $script:T_Native::UnlockForeground() }
        if ($a.tray) {
            if (-not $CoreReady) { return @($false, "Window control unavailable") }
            $r = $script:T_Shell::ToggleTray([bool]$env:WT_SESSION, $Dir)
            if ($r -eq 1) { return @($true, "Hidden to tray") }
            if ($r -eq 2) { return @($true, "Window restored") }
            return @($false, "Could not toggle window visibility")
        }
        elseif ($a.hotkey -eq "winshifts") {
            if (-not $NativeReady) { return @($false, "Keyboard helper unavailable") }
            $script:T_Native::SendWinShiftS()
            return @($true, "Screenshot triggered")
        }
        elseif ($a.url) {
            $bLbl = Open-BrowserUrl ([string]$a.url) $before
            return @($true, "Opened $lbl in $bLbl")
        }
        elseif ($a.app) {
            return (Open-DesktopApp ([string]$a.app) $before)
        }
        elseif ($a.browser) {
            $b = Get-DefaultBrowser
            $lbl = $b.label
            $procName = if ($b.exe) { [System.IO.Path]::GetFileNameWithoutExtension($b.exe) } else { "" }
            if ($NativeReady -and $procName -and $script:T_Native::FocusProcessWindow($procName)) {
                return @($true, "Focused $lbl")
            }
            if ($b.exe -and (Test-Path $b.exe)) { $proc = Start-Process -FilePath $b.exe -PassThru }
            else { $proc = Start-Process -FilePath "https://" -PassThru }
        }
        elseif ($a.open) { $proc = Start-Process -FilePath $a.open -PassThru }
        elseif ($a.run) {
            if ($a.args) { $proc = Start-Process -FilePath $a.run -ArgumentList $a.args -PassThru } else { $proc = Start-Process -FilePath $a.run -PassThru }
        }
        else { return @($false, "Action '$id' has no target") }
        if ($NativeReady) { Show-Launched $before $proc }
        return @($true, "Launched $lbl")
    } catch {
        return @($false, "${lbl}: $($_.Exception.Message)")
    }
}

function Test-IsAncestor([int]$candPid, [int]$targetPid) {
    if (-not $CoreReady -or $candPid -le 0 -or $targetPid -le 0) { return $false }
    $pairs = $script:T_Sys::ParentPairs()
    $map = @{}
    for ($i = 0; $i -lt ($pairs.Length - 1); $i += 2) { $map[$pairs[$i]] = $pairs[$i + 1] }
    $cur = $targetPid
    for ($k = 0; $k -lt 16 -and $map.ContainsKey($cur); $k++) {
        $par = $map[$cur]
        if ($par -eq $candPid) { return $true }
        $cur = $par
    }
    return $false
}

function Invoke-Kill($procId, [string]$name, [bool]$tree = $false, [string]$extraPids = "") {
    $procId = $procId -as [int]
    $targets = New-Object System.Collections.Generic.List[int]
    if ($procId -and $procId -ne $PID) { [void]$targets.Add($procId) }
    if ($extraPids) {
        foreach ($tok in ($extraPids -split ',')) {
            $eid = $tok.Trim() -as [int]
            if ($eid -and $eid -ne $PID -and -not $targets.Contains($eid)) { [void]$targets.Add($eid) }
        }
    }
    if ($targets.Count -eq 0) {
        if ($procId -eq $PID) { return @($false, "Refusing to end the agent") }
        return @($false, "Bad PID")
    }
    $primary = Get-Process -Id $targets[0] -ErrorAction SilentlyContinue
    if (-not $primary -and $targets.Count -eq 1) { return @($false, "PID $($targets[0]) already gone") }
    if ($primary) {
        if ($name -and $primary.ProcessName -ne $name) { return @($false, "PID $($targets[0]) is now $($primary.ProcessName), not $name. Not ending it") }
        if ($Protected -contains $primary.ProcessName.ToLower()) { return @($false, "$($primary.ProcessName) is protected") }
    }
    $killed = 0; $lastErr = ""
    foreach ($tid in $targets) {
        $p = Get-Process -Id $tid -ErrorAction SilentlyContinue
        if (-not $p) { continue }
        if ($Protected -contains $p.ProcessName.ToLower()) { continue }
        if ($tree -and (Test-IsAncestor $tid $PID)) { continue }
        $tkArgs = if ($tree) { @("/F", "/T", "/PID", "$tid") } else { @("/F", "/PID", "$tid") }
        $out = & taskkill.exe @tkArgs 2>&1
        if ($LASTEXITCODE -eq 0 -or -not (Get-Process -Id $tid -ErrorAction SilentlyContinue)) {
            $killed++
        } else {
            $lastErr = ($out -join " ").Trim()
        }
    }
    $label = if ($name) { $name } elseif ($primary) { $primary.ProcessName } else { "PID $procId" }
    if ($killed -gt 0) {
        $suffix = if ($tree) { "tree ($killed)" } else { "($($targets[0]))" }
        return @($true, "Force ended $label $suffix")
    }
    return @($false, "taskkill failed for ${label}: $lastErr")
}

# ---------------- websocket ----------------
function Send-Json($ws, $obj) {
    $json = if ($obj -is [string]) { $obj } else { $obj | ConvertTo-Json -Depth 6 -Compress }
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $seg = [ArraySegment[byte]]::new($bytes)
    if (-not $ws.SendAsync($seg, [Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait(15000)) {
        throw "send timed out"
    }
}

function Request-MediaUpdate([int]$ms = 350) { $script:MediaDue = (Get-Date).AddMilliseconds($ms); $script:MediaForce = $true }

function Handle-Message($ws, [string]$text) {
    if ($text -eq "pong") { return }
    try { $m = $text | ConvertFrom-Json } catch { return }
    switch ($m.type) {
        "watch" {
            $script:Watching = [bool]$m.on
            if ($script:Watching) { Request-MediaUpdate 0; $script:ClipDirty = $true; $script:PowerDirty = $true; $script:DcDirty = $true; $script:TeamsDirty = $true }
            Log ("Panel " + $(if ($script:Watching) { "open: streaming stats" } else { "closed: stats paused" }))
        }
        "discord-cfg" {
            $cid = [string]$m.clientId
            if ($cid -cne $script:DcClientId) {
                $script:DcClientId = $cid
                Reset-DcState $(if ($cid) { "Open Discord on this PC" } else { "" })
                Send-Json $ws (Get-Hello)
            }
        }
        "discord-token" {
            if ($m.ok -and $m.access_token) {
                Save-DcToken ([pscustomobject]@{ access_token = [string]$m.access_token; refresh_token = [string]$m.refresh_token })
                if ($script:DcPipe -and $script:DcPipe.IsOpen) {
                    $script:DcStage = "auth"
                    Send-DcCmd "AUTHENTICATE" @{ access_token = [string]$m.access_token }
                }
            } else {
                $err = if ($m.error) { [string]$m.error } else { "Discord auth failed" }
                if ($script:DcStage -eq "refresh" -and $script:DcPipe -and $script:DcPipe.IsOpen) {
                    if (Test-Path $DcTokenFile) { try { Remove-Item $DcTokenFile -Force } catch {} }
                    $script:DcStage = "authorize"
                    $script:DcStatus = "Click Authorize in Discord"
                    Send-DcCmd "AUTHORIZE" @{ client_id = $script:DcClientId; scopes = @("rpc", "rpc.voice.read", "rpc.voice.write") }
                    $script:DcDirty = $true
                } else {
                    Log "Discord token error: $err"
                    Reset-DcState $err
                    $script:DcNextTry = (Get-Date).AddSeconds(15)
                }
            }
        }
        "refresh" { Send-Json $ws (Get-Hello) }
        "cmd" {
            $res = $null; $after = $null; $quiet = $false
            switch ($m.cmd) {
                "launch"      { $res = Invoke-Launch ([string]$m.id) ([string]$m.text) ([string]$m.name) }
                "actions-set" { $res = Invoke-ActionsSet ([string]$m.text) $ws }
                "kill"     { $res = Invoke-Kill $m.pid $m.name ([bool]$m.on) ([string]$m.text) }
                "media"    { $res = Invoke-Media ([string]$m.action) $m.value; $quiet = $res[0]; Request-MediaUpdate 450 }
                "volume"   { $res = Invoke-Audio "volume" $m.value; $quiet = $res[0]; Request-MediaUpdate 150 }
                "mute"     { $res = Invoke-Audio "mute" $m.on; $quiet = $res[0]; Request-MediaUpdate 100 }
                "micmute"  { $res = Invoke-Audio "micmute" $m.on; $quiet = $res[0]; Request-MediaUpdate 100 }
                "clip-set" { $res = Set-ClipText ([string]$m.text) }
                "discord"  { $res = Invoke-Discord $m; $quiet = $res[0] }
                "teams"    { $res = Invoke-Teams $m $ws; $quiet = $res[0] }
                "approve"  {
                    $ok = $false
                    $aid = [string]$m.id
                    $act = [string]$m.action
                    $apInfo = $script:ActiveApprovals[$aid]
                    $dec = if ($act -eq "allow-1h") { "allow" } else { $act }
                    if ($HookReady) { $ok = $script:T_Hook::Resolve($aid, $dec, "Decided from Tether panel") }
                    $script:ActiveApprovals.Remove($aid)
                    if ($act -eq "allow-1h" -and $apInfo -and $apInfo.src) {
                        $grantSrc = [string]$apInfo.src
                        $script:ApprovalGrants[$grantSrc] = (NowMs) + 3600000
                        Log "Granted 1 hr auto-approval for $grantSrc"
                        foreach ($oid in @($script:ActiveApprovals.Keys)) {
                            if ($script:ActiveApprovals[$oid].src -eq $grantSrc) {
                                if ($HookReady) { [void]$script:T_Hook::Resolve($oid, "allow", "Allowed by 1 hr grant") }
                                $script:ActiveApprovals.Remove($oid)
                                try { Send-Json $ws ([pscustomobject]@{ type = "approval-done"; id = $oid }) } catch {}
                            }
                        }
                    }
                    $res = @($ok, $(if ($ok) { "" } else { "Approval request already expired" }))
                    $quiet = $ok
                }
                "power"    { $r = Invoke-Power ([string]$m.action); $res = @($r[0], $r[1]); $after = $r[2] }
                "quit"     { $script:Stopping = $true; $res = @($true, "Terminating Tether agent") }
                default    { $res = @($false, "Unknown command") }
            }
            if (-not $quiet) {
                Log "cmd $($m.cmd) $($m.id)$($m.pid)$($m.action) -> $($res[1])"
                Send-Json $ws ([pscustomobject]@{ type = "result"; ok = $res[0]; msg = $res[1] })
            }
            if ($script:Stopping) {
                Log "Stopped from panel"
                try { $ws.CloseAsync([Net.WebSockets.WebSocketCloseStatus]::NormalClosure, "Stopped from panel", [Threading.CancellationToken]::None).Wait(2000) } catch {}
                return
            }
            if ($after) { Start-Sleep -Milliseconds 300; & $after }
        }
    }
}

function Get-WpnStamp {
    try {
        return ([IO.File]::GetLastWriteTimeUtc($WpnPath).Ticks.ToString() + ":" + [IO.File]::GetLastWriteTimeUtc("$WpnPath-wal").Ticks.ToString())
    } catch { return "" }
}

# ---------------- Remote tool approval hooks (Claude Code & Antigravity) ----------------
$script:HookReady = $false
$script:ActiveApprovals = @{}
$script:ApprovalGrants = @{}

function Install-AgentHooks([bool]$enable) {
    $hookSrc = @'
param([string]$Source = "antigravity")
$ErrorActionPreference = "SilentlyContinue"
$dir = Join-Path $env:LOCALAPPDATA "Tether"
$cfgPath = Join-Path $dir "hook.json"
function Out-Fallback([string]$reason = "") {
    if ($Source -eq "claude") { Write-Output "{}"; return }
    $o = @{ decision = "ask" }
    if ($reason) { $o.reason = $reason }
    Write-Output ($o | ConvertTo-Json -Compress)
}
try {
    [Console]::InputEncoding = [Text.Encoding]::UTF8
    $raw = [Console]::In.ReadToEnd()
    if (-not (Test-Path $cfgPath)) { Out-Fallback; exit 0 }
    $cfg = Get-Content -Path $cfgPath -Raw | ConvertFrom-Json
    if (-not $cfg.port -or [int]$cfg.port -le 0) { Out-Fallback; exit 0 }
    if (-not $raw -or -not $raw.Trim()) { $raw = "{}" }
    $body = '{"source":"' + $Source + '","payload":' + $raw.Trim() + '}'
    $req = [Net.HttpWebRequest]::Create("http://127.0.0.1:" + $cfg.port + "/hook")
    $req.Method = "POST"
    $req.ContentType = "application/json; charset=utf-8"
    $req.Proxy = $null
    $req.ServicePoint.Expect100Continue = $false
    $req.Timeout = 95000
    $req.ReadWriteTimeout = 95000
    if ($cfg.token) { $req.Headers.Add("X-Tether-Token", [string]$cfg.token) }
    $bytes = [Text.Encoding]::UTF8.GetBytes($body)
    $req.ContentLength = $bytes.Length
    $rs = $req.GetRequestStream()
    $rs.Write($bytes, 0, $bytes.Length)
    $rs.Close()
    $resp = $req.GetResponse()
    $sr = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
    $resTxt = $sr.ReadToEnd()
    $sr.Close()
    $resp.Close()
    $res = $resTxt | ConvertFrom-Json
    $dec = if ($res.decision -in @("allow","deny","ask","force_ask")) { [string]$res.decision } else { "ask" }
    $rsn = if ($res.reason) { [string]$res.reason } else { "" }
    if ($Source -eq "claude") {
        if ($dec -eq "force_ask") { $dec = "ask" }
        $out = @{ hookSpecificOutput = @{ hookEventName = "PreToolUse"; permissionDecision = $dec; permissionDecisionReason = $rsn } }
        Write-Output ($out | ConvertTo-Json -Depth 4 -Compress)
    } else {
        $out = @{ decision = $dec }
        if ($rsn) { $out.reason = $rsn }
        Write-Output ($out | ConvertTo-Json -Compress)
    }
} catch {
    Out-Fallback
}
exit 0
'@
    if ($enable) {
        try {
            $cur = if (Test-Path $HookScript) { Get-Content -Path $HookScript -Raw } else { "" }
            if ($cur -cne $hookSrc) { [IO.File]::WriteAllText($HookScript, $hookSrc, [Text.UTF8Encoding]::new($false)) }
        } catch {}
    }

    $claudeCmd = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$HookScript`" -Source claude"
    $agyCmd    = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$HookScript`" -Source antigravity"

    # Claude Code (~/.claude/settings.json)
    $claudeDir = Join-Path $env:USERPROFILE ".claude"
    $claudeCfg = Join-Path $claudeDir "settings.json"
    if (Test-Path $claudeDir) {
        try {
            $root = if (Test-Path $claudeCfg) { Get-Content -Path $claudeCfg -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
            if (-not $root) { $root = [pscustomobject]@{} }
            $hooksObj = if ($root.PSObject.Properties["hooks"]) { $root.hooks } else { [pscustomobject]@{} }
            $pre = @()
            if ($hooksObj.PSObject.Properties["PreToolUse"] -and $hooksObj.PreToolUse) {
                $pre = @($hooksObj.PreToolUse | Where-Object {
                    $has = $false
                    if ($_.hooks) { foreach ($h in $_.hooks) { if ([string]$h.command -like "*tether-hook.ps1*") { $has = $true } } }
                    -not $has
                })
            }
            if ($enable) {
                $pre += [pscustomobject]@{
                    matcher = "Bash|Edit|Write|MultiEdit"
                    hooks   = @([pscustomobject]@{ type = "command"; command = $claudeCmd; timeout = 100 })
                }
            }
            if ($hooksObj.PSObject.Properties["PreToolUse"]) { $hooksObj.PreToolUse = $pre }
            else { $hooksObj | Add-Member -NotePropertyName "PreToolUse" -NotePropertyValue $pre }
            if ($root.PSObject.Properties["hooks"]) { $root.hooks = $hooksObj }
            else { $root | Add-Member -NotePropertyName "hooks" -NotePropertyValue $hooksObj }
            [IO.File]::WriteAllText($claudeCfg, ($root | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
        } catch {}
    }

    # Antigravity global hooks (~/.gemini/config/hooks.json)
    $gemDir = Join-Path $env:USERPROFILE ".gemini"
    $agyCfgDir = Join-Path $gemDir "config"
    $agyCfg = Join-Path $agyCfgDir "hooks.json"
    if (Test-Path $gemDir) {
        try {
            if (-not (Test-Path $agyCfgDir)) { New-Item -ItemType Directory -Force -Path $agyCfgDir | Out-Null }
            $root = if (Test-Path $agyCfg) { Get-Content -Path $agyCfg -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
            if (-not $root) { $root = [pscustomobject]@{} }
            if ($enable) {
                $entry = [pscustomobject]@{
                    PreToolUse = @(
                        [pscustomobject]@{
                            matcher = "run_command|write_to_file|replace_file_content|multi_replace_file_content"
                            hooks   = @([pscustomobject]@{ type = "command"; command = $agyCmd; timeout = 100 })
                        }
                    )
                }
                if ($root.PSObject.Properties["tether-approval"]) { $root."tether-approval" = $entry }
                else { $root | Add-Member -NotePropertyName "tether-approval" -NotePropertyValue $entry }
                [IO.File]::WriteAllText($agyCfg, ($root | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
            } elseif ($root.PSObject.Properties["tether-approval"]) {
                $root.PSObject.Properties.Remove("tether-approval")
                [IO.File]::WriteAllText($agyCfg, ($root | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
            }
        } catch {}
    }
}

function Convert-HookRequest($item) {
    $src = "antigravity"; $tool = "tool"; $summary = ""; $detail = ""; $cwd = ""; $sess = ""
    try {
        $j = $item.Body | ConvertFrom-Json
        if ($j.source -eq "claude") { $src = "claude" }
        $p = $j.payload
        if ($p) {
            if ($p.cwd) { $cwd = Split-Path ([string]$p.cwd) -Leaf }
            if ($src -eq "claude") {
                $tool = [string]$p.tool_name
                if ($p.session_id) { $sess = ([string]$p.session_id).Substring(0, [math]::Min(8, ([string]$p.session_id).Length)) }
                $ti = $p.tool_input
                if ($ti) {
                    if ($ti.command) {
                        $summary = if ($ti.description) { [string]$ti.description } else { ([string]$ti.command -split "\r?\n")[0] }
                        $detail = [string]$ti.command
                    } elseif ($ti.file_path) {
                        $summary = [string]$ti.file_path
                        $detail = $ti | ConvertTo-Json -Depth 4
                    } else {
                        $detail = $ti | ConvertTo-Json -Depth 4
                    }
                }
            } else {
                $tc = $p.toolCall
                if ($p.modelName) { $sess = [string]$p.modelName }
                if ($tc) {
                    $tool = [string]$tc.name
                    $a = $tc.args
                    if ($a) {
                        if ($a.CommandLine) {
                            $summary = if ($a.Cwd) { [string]$a.Cwd } else { [string]$p.cwd }
                            $detail = [string]$a.CommandLine
                        } elseif ($a.TargetFile) {
                            $summary = [string]$a.TargetFile
                            $detail = $a | ConvertTo-Json -Depth 4
                        } elseif ($a.AbsolutePath) {
                            $summary = [string]$a.AbsolutePath
                            $detail = $a | ConvertTo-Json -Depth 4
                        } else {
                            $detail = $a | ConvertTo-Json -Depth 4
                        }
                    }
                }
            }
        }
    } catch { $detail = [string]$item.Body }
    if ($summary.Length -gt 280) { $summary = $summary.Substring(0, 280) + "..." }
    if ($detail.Length -gt 3800) { $detail = $detail.Substring(0, 3800) + "`n..." }
    [pscustomobject]@{
        id        = [string]$item.Id
        source    = $src
        tool      = $tool
        summary   = $summary
        detail    = $detail
        cwd       = $cwd
        session   = $sess
        createdAt = (NowMs)
        expiresAt = (NowMs) + 90000
    }
}

if ($AllowApprovals -and $CoreReady -and $script:T_Hook) {
    try {
        Install-AgentHooks $true
        $hookTok = [Guid]::NewGuid().ToString("N")
        $hookPort = $script:T_Hook::Start($hookTok)
        @{ port = $hookPort; token = $hookTok } | ConvertTo-Json -Compress | Set-Content -Path $HookCfgFile -Encoding UTF8
        $script:HookReady = $true
        Log "Tool approval hooks ready on 127.0.0.1:$hookPort"
    } catch {
        Log "Tool approval bridge unavailable: $($_.Exception.Message)"
    }
} else {
    Install-AgentHooks $false
    if (Test-Path $HookCfgFile) { try { Remove-Item $HookCfgFile -Force } catch {} }
}

function Start-Session($ws) {
    Set-ShellIdentity $true
    Send-Json $ws (Get-Hello)
    $buf = New-Object byte[] 65536
    $seg = [ArraySegment[byte]]::new($buf)
    $ms = New-Object System.IO.MemoryStream
    $recv = $null
    $nextStats = [DateTime]::MinValue
    $nextNotif = [DateTime]::MinValue
    $lastWpnStamp = ""
    $nextClip  = [DateTime]::MinValue
    $nextTitle = (Get-Date).AddSeconds(4)
    $nextPing  = (Get-Date).AddSeconds(30)
    $script:MediaDue = [DateTime]::MinValue; $script:MediaForce = $true
    $lastMediaKey = ""; $lastMediaSent = [DateTime]::MinValue

    while ($ws.State -eq [Net.WebSockets.WebSocketState]::Open -and -not $script:Stopping) {
        if ($CoreReady -and $script:T_Shell::TrayExitRequested) { $script:Stopping = $true; break }
        if (-not $recv) { $recv = $ws.ReceiveAsync($seg, [Threading.CancellationToken]::None) }
        if ($recv.Wait(75)) {
            $r = $recv.Result
            $recv = $null
            if ($r.MessageType -eq [Net.WebSockets.WebSocketMessageType]::Close) { Log "Server closed the connection"; break }
            $ms.Write($buf, 0, $r.Count)
            if ($r.EndOfMessage) {
                $text = [Text.Encoding]::UTF8.GetString($ms.ToArray())
                $ms.SetLength(0)
                Handle-Message $ws $text
            }
        }

        $now = Get-Date
        if ($script:Watching -and $now -ge $nextStats) {
            Send-Json $ws (Get-Stats)
            $nextStats = $now.AddSeconds($StatsInterval)
        }
        # media: send when something other than the position changes, or every 10 s to resync the position
        if ($script:Watching -and $now -ge $script:MediaDue) {
            $st = Get-MediaState
            $key = ($st | Select-Object np, vol, mute, mic | ConvertTo-Json -Depth 4 -Compress) -replace '"pos":[0-9.]+,?', ''
            if ($script:MediaForce -or $key -cne $lastMediaKey -or ($now - $lastMediaSent).TotalSeconds -ge 10) {
                Send-Json $ws $st
                $lastMediaKey = $key; $lastMediaSent = $now
            }
            $script:MediaForce = $false
            $script:MediaDue = $now.AddSeconds($MediaInterval)
        }
        if ($now -ge $nextClip) {
            Update-Clip
            if ($script:Watching -and $script:ClipDirty -and $ClipboardSync -and $NativeReady) {
                Send-Json $ws ([pscustomobject]@{ type = "clip"; text = $script:ClipText; at = $script:ClipAt })
                $script:ClipDirty = $false
            }
            $nextClip = $now.AddSeconds(0.5)
        }
        if ($script:PowerPending -and (NowMs) -gt $script:PowerPending.at + 60000) { $script:PowerPending = $null; $script:PowerDirty = $true }
        if ($script:Watching -and $script:PowerDirty) {
            Send-Json $ws ([pscustomobject]@{ type = "power"; pending = $script:PowerPending })
            $script:PowerDirty = $false
        }
        if ($NotifReady) {
            $wpnStamp = Get-WpnStamp
            if ($wpnStamp -cne $lastWpnStamp -or $now -ge $nextNotif) {
                $lastWpnStamp = $wpnStamp
                foreach ($n in Read-Notifications) {
                    Log "Notification from $($n.app): $($n.title)"
                    Note-TeamsNotif $n
                    Send-Json $ws $n
                }
                $nextNotif = $now.AddSeconds($NotifInterval)
            }
        }
        Step-Discord $ws
        Step-Teams $ws
        if ($script:HookReady) {
            foreach ($hr in $script:T_Hook::Drain()) {
                $ap = Convert-HookRequest $hr
                $nowMs = NowMs
                if ($script:ApprovalGrants.ContainsKey($ap.source)) {
                    if ($nowMs -lt $script:ApprovalGrants[$ap.source]) {
                        [void]$script:T_Hook::Resolve($hr.Id, "allow", "Allowed by 1 hr grant")
                        Log "Auto-allowed [$($ap.source)] $($ap.tool) (1 hr grant)"
                        continue
                    } else {
                        $script:ApprovalGrants.Remove($ap.source)
                    }
                }
                if (-not $script:Watching) {
                    [void]$script:T_Hook::Resolve($hr.Id, "ask", "Tether panel is not open")
                    continue
                }
                $script:ActiveApprovals[$ap.id] = @{ exp = $ap.expiresAt; src = $ap.source }
                Log "Approval request [$($ap.source)] $($ap.tool): $($ap.summary)"
                Send-Json $ws ([pscustomobject]@{ type = "approval"; req = $ap })
            }
            if ($script:ActiveApprovals.Count -gt 0) {
                $nowMs = NowMs
                foreach ($k in @($script:ActiveApprovals.Keys)) {
                    if ($nowMs -gt $script:ActiveApprovals[$k].exp) {
                        $script:ActiveApprovals.Remove($k)
                        try { Send-Json $ws ([pscustomobject]@{ type = "approval-done"; id = $k }) } catch {}
                    }
                }
            }
        }
        if ($now -ge $nextTitle) {
            Set-ShellIdentity $false
            $nextTitle = $now.AddSeconds(4)
        }
        if ($now -ge $nextPing) {
            Send-Json $ws "ping"
            $nextPing = $now.AddSeconds(30)
        }
    }
}

# ---------------- main loop ----------------
$backoff = 1
$script:Stopping = $false
Log "Tether agent starting as '$PcName' for $Email -> $Server"
Log ("Power controls " + $(if ($AllowPower) { "on" } else { "off" }) + "; clipboard sync " + $(if ($ClipboardSync -and $NativeReady) { "on" } else { "off" }) + "; discord " + $(if ($DiscordEnabled -and $DcPipeReady) { "on" } else { "off" }) + "; approvals " + $(if ($script:HookReady) { "on" } else { "off" }))
try {
    while (-not $script:Stopping) {
        $script:Watching = $false
        $ws = New-Object System.Net.WebSockets.ClientWebSocket
        try {
            $ws.Options.SetRequestHeader("Authorization", "Bearer $Email")
            $ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(20)
            $uri = [Uri]("{0}?pc={1}" -f $Server, [Uri]::EscapeDataString($PcName))
            Log "Connecting..."
            if (-not $ws.ConnectAsync($uri, [Threading.CancellationToken]::None).Wait(15000)) { throw "connect timed out" }
            Log "Connected"
            $backoff = 1
            Start-Session $ws
        } catch {
            $e = $_.Exception
            $msg = $e.Message
            while ($e.InnerException) { $e = $e.InnerException; $msg += " | " + $e.Message }
            Log "Connection lost: $msg"
            if ($msg -match "'401'") { Log "$Email isn't registered in the Worker. Add it as a *_TOKEN secret, or run with -Reset to use another email." }
            if ($msg -match "'403'") { Log "This PC was removed in the panel. Allow it again under Settings > Removed PCs." }
        } finally {
            if ($script:HookReady) { try { $script:T_Hook::ResolveAll("ask", "Reconnecting to Tether") } catch {}; $script:ActiveApprovals.Clear() }
            try { $ws.Dispose() } catch {}
        }
        Start-Sleep -Seconds $backoff
        $backoff = [math]::Min($backoff * 2, 30)
    }
} catch {
    $errMsg = $_.Exception.Message
    $pos = if ($_.InvocationInfo) { ($_.InvocationInfo.PositionMessage -replace '\r?\n', ' ') } else { "" }
    try { Log "Fatal loop error: $errMsg $pos" } catch { Write-Host "Fatal loop error: $errMsg $pos" -ForegroundColor Red }
    try { if (-not [Console]::IsInputRedirected) { Write-Host "Press Enter to exit..." -ForegroundColor Yellow; $null = Read-Host } } catch {}
} finally {
    Reset-BannerPin
    if ($CoreReady) { try { $script:T_Shell::StopTray() } catch {} }
    if ($script:HookReady) { try { $script:T_Hook::Stop() } catch {} }
    if (Test-Path $HookCfgFile) { try { Remove-Item $HookCfgFile -Force } catch {} }
}
}
