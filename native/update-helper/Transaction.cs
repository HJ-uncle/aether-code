using System;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

internal sealed class Request
{
    public string directory { get; set; }
    public string app { get; set; }
    public string version { get; set; }
    public string publisher { get; set; }
    public string target { get; set; }
    public string previous { get; set; }
    public string targetSha512 { get; set; }
    public string previousVersion { get; set; }
    public string previousSha512 { get; set; }
    public int pid { get; set; }
    public bool restart { get; set; }
}

internal interface IHost
{
    bool AuthorizedExit();
    bool Exclusive();
    void Verify();
    bool Install(string path);
    bool Crashed();
    void RestartPrevious();
}

internal sealed class Transaction
{
    readonly Request request;
    readonly string folder;
    readonly IHost host;
    readonly JavaScriptSerializer json = new JavaScriptSerializer();

    public Transaction(Request request, string folder, IHost host)
    {
        this.request = request;
        this.folder = folder;
        this.host = host;
    }

    static void Write(string path, string value)
    {
        using (var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            byte[] bytes = Encoding.UTF8.GetBytes(value);
            file.Write(bytes, 0, bytes.Length);
            file.Flush(true);
        }
    }

    void Phase(string state)
    {
        string path = Path.Combine(folder, "phase");
        Write(path + ".tmp", state);
        if (File.Exists(path)) File.Replace(path + ".tmp", path, null);
        else File.Move(path + ".tmp", path);
    }

    public void Run()
    {
        Write(Path.Combine(folder, "transaction.json"), json.Serialize(request));
        Phase("waiting");
        if (!host.AuthorizedExit() || !host.Exclusive()) { Phase("refused"); return; }
        // Only a healthy boot removes the quarantine. Never replay a persisted request after a crash.
        string pending = Path.Combine(request.directory, "pending-" + request.version + ".json");
        Write(pending, json.Serialize(new { app = request.app, transaction = Path.GetFileName(folder) }));
        Phase("verifying");
        try { host.Verify(); }
        catch
        {
            Phase("verification-failed");
            throw;
        }
        try
        {
            if (!host.Exclusive()) { Phase("blocked"); return; }
            Phase("installing");
            if (host.Install(request.target))
            {
                Phase("awaiting-health");
                if (!request.restart || !host.Crashed() || File.Exists(Path.Combine(folder, "healthy.json"))) return;
            }
            // Only a definite failure permits rollback; never install over a live application.
            // Retain independent evidence even if the next phase replacement is lost.
            Write(Path.Combine(folder, "rollback-started"), request.version);
            Phase("rollback-pending");
            if (!host.Exclusive()) { Phase("rollback-blocked"); return; }
            Phase("rolling-back");
            if (!host.Install(request.previous)) { Phase("rollback-failed"); return; }
            Phase("rolled-back");
        }
        catch
        {
            // A timeout is not an installer failure: it may still own the installation.
            Phase(File.Exists(Path.Combine(folder, "rollback-started")) ? "rollback-unknown" : "install-unknown");
            throw;
        }
        if (request.restart) host.RestartPrevious();
    }
}
