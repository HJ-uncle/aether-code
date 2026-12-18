// Lab-only adapter, linked with Transaction.cs, never Windows.cs or a product installer.
using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

internal sealed class LabHost : IHost
{
    readonly string scenario;
    readonly Request request;

    LabHost(string scenario, Request request)
    {
        this.scenario = scenario;
        this.request = request;
    }

    public bool AuthorizedExit() { return true; }
    public bool Exclusive() { return true; }
    public void RestartPrevious() { }
    public bool Crashed() { return scenario == "rollback" || scenario == "rollback-cut"; }

    static FileStream Pin(string name, string expected)
    {
        var file = File.Open(name, FileMode.Open, FileAccess.Read, FileShare.Read);
        using (var hash = SHA512.Create())
            if (Convert.ToBase64String(hash.ComputeHash(file)) != expected) throw new InvalidDataException();
        return file;
    }

    public void Verify()
    {
        // The parent verified both temporary Ed25519 signatures. Recheck those exact bytes here.
        using (Pin(request.previous, request.previousSha512))
        using (Pin(request.target, request.targetSha512)) { }
    }

    public bool Install(string path)
    {
        bool upgrade = path == request.target;
        if (!upgrade && path != request.previous) throw new InvalidDataException();
        using (Pin(path, upgrade ? request.targetSha512 : request.previousSha512))
        using (var installer = Process.Start(new ProcessStartInfo(path, "/S") { UseShellExecute = false }))
        {
            if (!installer.WaitForExit(15000) || installer.ExitCode != 0) throw new IOException("Fixture failed");
        }
        string version = File.ReadAllText(Path.Combine("payload", "version.txt"));
        if (version != (upgrade ? "2.0.0" : "1.0.0")) throw new InvalidDataException();
        File.AppendAllText("applied.log", version + "\n");
        // Cut this lab host only, after the actual file replacement, before the transaction can commit.
        if ((upgrade && scenario == "install-cut") || (!upgrade && scenario == "rollback-cut")) Environment.Exit(86);
        return true;
    }

    static int Main()
    {
        try
        {
            var run = new DirectoryInfo(Environment.CurrentDirectory);
            if (run.Parent.Parent.Name != "update-lab" || run.Parent.Parent.Parent.Name != ".e2e-tmp" ||
                !run.Parent.Name.StartsWith("native-") || !File.Exists("lab-only")) throw new InvalidDataException();
            var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8).ReadLine();
            var request = new JavaScriptSerializer().Deserialize<Request>(input);
            request.target = Path.Combine(run.FullName, "fixture-2.0.0.exe");
            request.previous = Path.Combine(run.FullName, "fixture-1.0.0.exe");
            request.directory = Path.Combine(run.FullName, "journal");
            request.version = "2.0.0";
            request.previousVersion = "1.0.0";
            request.restart = true;
            string transaction = Directory.CreateDirectory(Path.Combine(request.directory, "txn-LAB001")).FullName;
            File.WriteAllText(Path.Combine(transaction, "authorized"), "");
            var host = new LabHost(run.Name, request);
            new LabHost("seed", request).Install(request.previous);
            new Transaction(request, transaction, host).Run();
            return 0;
        }
        catch (Exception ex) { Console.Error.WriteLine(ex); return 1; }
    }
}
