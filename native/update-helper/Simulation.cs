// Compiled only by update-helper.test.ts. No Windows host, process launch or installer is linked.
using System;
using System.IO;

internal sealed class Simulation : IHost
{
    string scenario, folder;
    int checks;
    string trace = "";
    public bool AuthorizedExit() { return scenario != "cancel"; }
    public bool Exclusive() { return scenario != "busy" && !(scenario == "race" && ++checks == 2); }
    public void Verify() { if (scenario == "untrusted") throw new InvalidDataException(); }
    public bool Install(string path)
    {
        trace += path;
        if (scenario == "timeout" || (scenario == "rollback-timeout" && path == "P")) throw new TimeoutException();
        return scenario != "double-failure" && !(path == "N" && scenario == "failure");
    }
    public bool Crashed()
    {
        trace += "L";
        if (scenario == "healthy") File.Move(Path.Combine(Path.GetDirectoryName(folder), "pending-2.0.0.json"), Path.Combine(folder, "healthy.json"));
        return scenario == "crash" || scenario == "healthy" || scenario == "rollback-timeout";
    }
    public void RestartPrevious() { trace += "R"; }

    static void Check(string scenario, string expected, string phase, bool pending)
    {
        var root = Path.GetFullPath(scenario);
        var folder = Directory.CreateDirectory(Path.Combine(root, "txn-ABC123")).FullName;
        var host = new Simulation { scenario = scenario, folder = folder };
        var request = new Request { directory = root, version = "2.0.0", target = "N", previous = "P", restart = scenario != "later" };
        try { new Transaction(request, folder, host).Run(); }
        catch (InvalidDataException) { if (scenario != "untrusted") throw; }
        catch (TimeoutException) { if (scenario != "timeout" && scenario != "rollback-timeout") throw; }
        if (host.trace != expected || File.ReadAllText(Path.Combine(folder, "phase")) != phase ||
            File.Exists(Path.Combine(root, "pending-2.0.0.json")) != pending) throw new Exception(scenario);
    }

    static void Main()
    {
        Check("cancel", "", "refused", false);
        Check("busy", "", "refused", false);
        Check("race", "", "blocked", true);
        Check("untrusted", "", "verification-failed", true);
        Check("later", "N", "awaiting-health", true);
        Check("clean-exit", "NL", "awaiting-health", true);
        Check("healthy", "NL", "awaiting-health", false);
        Check("failure", "NPR", "rolled-back", true);
        Check("double-failure", "NP", "rollback-failed", true);
        Check("crash", "NLPR", "rolled-back", true);
        Check("timeout", "N", "install-unknown", true);
        Check("rollback-timeout", "NLP", "rollback-unknown", true);
    }
}
