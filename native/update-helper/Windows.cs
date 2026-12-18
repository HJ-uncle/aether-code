using System;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal sealed class WindowsHost : IHost, IDisposable
{
    readonly Request request;
    readonly Process parent;
    FileStream target, previous;

    static bool Same(string a, string b) { return String.Equals(a, b, StringComparison.OrdinalIgnoreCase); }

    static void Local(string path)
    {
        if (!Regex.IsMatch(path, @"^[a-zA-Z]:\\") || !Same(path, Path.GetFullPath(path)) || path.IndexOf(':', 2) >= 0)
            throw new InvalidDataException();
        for (; path != null; path = Path.GetDirectoryName(path))
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
    }

    WindowsHost(Request request, string folder)
    {
        Local(folder);
        Local(request.app);
        if (!Same(Path.GetDirectoryName(folder), request.directory) || !Same(Path.GetFileName(request.app), "aether-code.exe") ||
            !Regex.IsMatch(request.version, @"^\d+\.\d+\.\d+(-beta\.\d+)?\z") || String.IsNullOrWhiteSpace(request.publisher) ||
            request.targetSha512 == request.previousSha512 || Same(request.target, request.previous)) throw new InvalidDataException();
        this.request = request;
        parent = Process.GetProcessById(request.pid);
        // Open the process handle before signalling READY. PID reuse cannot satisfy WaitForExit.
        if (!Same(parent.MainModule.FileName, request.app) || parent.Handle == IntPtr.Zero) throw new InvalidDataException();
    }

    public void Dispose()
    {
        parent.Dispose();
        if (target != null) target.Dispose();
        if (previous != null) previous.Dispose();
    }

    bool OtherInstance()
    {
        using (var search = new ManagementObjectSearcher("SELECT ProcessId,ExecutablePath,CommandLine FROM Win32_Process WHERE Name='aether-code.exe'"))
        using (var rows = search.Get())
        {
            foreach (ManagementObject row in rows)
            {
                if ((uint)row["ProcessId"] == request.pid) continue;
                string path = row["ExecutablePath"] as string;
                if (String.IsNullOrEmpty(path)) return true;
                if (Same(path, request.app) && !Regex.IsMatch((string)row["CommandLine"] ?? "", @"\s--type=[a-z-]+(\s|$)")) return true;
            }
        }
        return false;
    }

    public bool AuthorizedExit()
    {
        if (OtherInstance()) return false;
        using (var output = Console.OpenStandardOutput()) output.WriteByte(1);
        var watch = Stopwatch.StartNew();
        while (!parent.WaitForExit(250))
            if (File.Exists("cancelled") || watch.ElapsedMilliseconds > 120000) return false;
        return parent.ExitCode == 0 && File.Exists("authorized") && !File.Exists("cancelled");
    }

    public bool Exclusive()
    {
        // Allow Chromium children a short grace period, then fail closed even on an inaccessible process.
        for (int i = 0; i < 12; i++)
        {
            bool busy = false;
            foreach (var process in Process.GetProcessesByName("aether-code"))
            using (process)
            {
                try { busy |= Same(process.MainModule.FileName, request.app); }
                catch (Exception) { busy = true; }
            }
            if (!busy) return true;
            Thread.Sleep(250);
        }
        return false;
    }

    FileStream Pin(string path, string expected)
    {
        Local(path);
        if (!Same(Path.GetDirectoryName(path), Path.Combine(request.directory, "downloads")) || !Same(Path.GetExtension(path), ".exe"))
            throw new InvalidDataException();
        var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        try
        {
            using (var hash = SHA512.Create())
                if (Convert.ToBase64String(hash.ComputeHash(file)) != expected) throw new InvalidDataException();
            return file;
        }
        catch { file.Dispose(); throw; }
    }

    static ProcessStartInfo Command(string path, string args)
    {
        return new ProcessStartInfo(path, args) { UseShellExecute = false, CreateNoWindow = true };
    }

    public void Verify()
    {
        // Keep both handles deny-write/deny-delete through installation and any rollback.
        target = Pin(request.target, request.targetSha512);
        previous = Pin(request.previous, request.previousSha512);
        var info = Command(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"),
            "-NoProfile -NonInteractive -Command \"$ErrorActionPreference='Stop'; foreach($p in @($env:TARGET_FILE,$env:PREVIOUS_FILE)) { " +
            "$s=Get-AuthenticodeSignature -LiteralPath $p; if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -cne $env:UPDATE_SUBJECT) { exit 1 } }\"");
        info.EnvironmentVariables["TARGET_FILE"] = request.target;
        info.EnvironmentVariables["PREVIOUS_FILE"] = request.previous;
        info.EnvironmentVariables["UPDATE_SUBJECT"] = request.publisher;
        using (var process = Process.Start(info))
            if (!process.WaitForExit(120000) || process.ExitCode != 0) throw new InvalidDataException();
    }

    public bool Install(string path)
    {
        using (var installer = Process.Start(Command(path, "/S --updated")))
        {
            if (!installer.WaitForExit(900000)) throw new TimeoutException();
            if (installer.ExitCode != 0 || !File.Exists(request.app)) return false;
            var expected = Same(path, request.previous) ? request.previousVersion : request.version;
            var actual = FileVersionInfo.GetVersionInfo(request.app).ProductVersion;
            return actual == expected || actual == expected + ".0";
        }
    }

    Process Launch()
    {
        var info = Command(request.app, "--updated");
        info.WorkingDirectory = Path.GetDirectoryName(request.app);
        return Process.Start(info);
    }

    public bool Crashed()
    {
        try
        {
            using (var app = Launch())
            {
                var watch = Stopwatch.StartNew();
                while (!app.WaitForExit(500))
                    if (File.Exists("healthy.json") || watch.ElapsedMilliseconds > 120000) return false;
                return app.ExitCode != 0;
            }
        }
        catch (System.ComponentModel.Win32Exception) { return true; }
    }

    public void RestartPrevious() { Launch().Dispose(); }

    static int Main()
    {
        try
        {
            string folder = Environment.CurrentDirectory;
            var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8).ReadLine();
            var request = new JavaScriptSerializer().Deserialize<Request>(input);
            using (var host = new WindowsHost(request, folder))
            using (var hash = SHA256.Create())
            {
                var key = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(request.app.ToUpperInvariant())));
                bool created;
                using (var mutex = new Mutex(true, @"Global\AetherUpdate-" + key, out created))
                {
                    if (!created) return 2;
                    new Transaction(request, folder, host).Run();
                }
            }
            return 0;
        }
        catch { return 1; }
    }
}
