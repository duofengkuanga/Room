using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading;

[DataContract]
internal sealed class UpgradeRequest
{
    [DataMember(IsRequired = true)] public string target;
    [DataMember(IsRequired = true)] public string previous;
    [DataMember(IsRequired = true)] public string next;
    [DataMember(IsRequired = true)] public string version;
    [DataMember(IsRequired = true)] public int pid;
}

[DataContract]
internal sealed class UpgradeStatus
{
    [DataMember] public string state;
    [DataMember] public string reason;
    [DataMember] public string version;
    [DataMember] public int worker_pid;
    [DataMember] public string at;
}

public sealed class WindowsUpgradeHelper
{
    private readonly string job;
    private readonly string target;
    private readonly string payload;
    private readonly string backup;
    private readonly string displaced;
    private readonly string status;
    private readonly UpgradeRequest request;
    private bool replaced;
    private static readonly Regex HexDigest = new Regex(@"\A[0-9a-f]{64}\z");
    private const string NumberPart = "(0|[1-9][0-9]*)";
    private const string PrePart = "(" + NumberPart + "|[0-9]*[A-Za-z-][A-Za-z0-9-]*)";
    private const string BuildPart = "[A-Za-z0-9-]+";
    private static readonly Regex ReleaseVersion = new Regex(@"\Av?" + NumberPart + "[.]" + NumberPart + "[.]" + NumberPart +
        "(-" + PrePart + "([.]" + PrePart + ")*)?([+]" + BuildPart + "([.]" + BuildPart + @")*)?\z");

    private WindowsUpgradeHelper(string directory)
    {
        DirectoryInfo dir = new DirectoryInfo(directory);
        if (!dir.Exists || (dir.Attributes & FileAttributes.ReparsePoint) != 0 ||
            !dir.Name.StartsWith(".room-upgrade-", StringComparison.Ordinal) || dir.Parent == null)
            throw new IOException("Invalid Room staging directory.");
        job = dir.FullName;
        payload = Path.Combine(job, "candidate.exe");
        backup = Path.Combine(job, "replaced.exe");
        displaced = Path.Combine(job, "displaced.exe");
        status = Path.Combine(job, "status.json");
        string manifest = Path.Combine(job, "request.json");
        Regular(manifest);
        Regular(status);
        using (FileStream stream = File.OpenRead(manifest))
        {
            if (stream.Length > 65536) throw new IOException("Invalid Room manifest size.");
            request = (UpgradeRequest)new DataContractJsonSerializer(typeof(UpgradeRequest)).ReadObject(stream);
        }
        if (request == null || request.pid < 1 || !HexDigest.IsMatch(request.previous ?? "") ||
            !HexDigest.IsMatch(request.next ?? "") || !ReleaseVersion.IsMatch(request.version ?? ""))
            throw new IOException("Invalid Room upgrade request.");
        target = Path.GetFullPath(request.target);
        if (!EqualPath(target, Path.Combine(dir.Parent.FullName, "room.exe"))) throw new IOException("Unexpected upgrade target.");
    }

    private static bool EqualPath(string a, string b)
    {
        return String.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase);
    }

    private static void Regular(string path)
    {
        if ((File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw new IOException("Expected a regular file: " + path);
    }

    private static string Digest(string path)
    {
        Regular(path);
        using (FileStream input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
        using (SHA256 hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }

    private void State(string state, string reason)
    {
        string temporary = Path.Combine(job, Guid.NewGuid().ToString("N") + ".status");
        try
        {
            UpgradeStatus record = new UpgradeStatus {
                state = state, reason = reason, version = request.version,
                worker_pid = Process.GetCurrentProcess().Id, at = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture)
            };
            using (FileStream output = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                new DataContractJsonSerializer(typeof(UpgradeStatus)).WriteObject(output, record);
                output.Flush(true);
            }
            File.Replace(temporary, status, null);
        }
        finally { File.Delete(temporary); }
    }

    private int Conflict(string reason) { State("conflict", reason); return 2; }

    private int Replace()
    {
        using (Process origin = Process.GetProcessById(request.pid))
        {
            if (!EqualPath(origin.MainModule.FileName, target)) throw new IOException("Upgrade process does not own the target executable.");
            if (Digest(payload) != request.next) throw new IOException("Staged Room bytes failed verification.");
            if (Digest(target) != request.previous) return Conflict("The installed executable changed.");
            State("waiting", "Waiting for the original Room process to exit.");
            if (!origin.WaitForExit(120000)) throw new IOException("The original process did not exit in time.");
        }
        string lockPath = Path.Combine(Path.GetDirectoryName(target), ".room-upgrade.lock");
        FileStream upgradeLock;
        try { upgradeLock = new FileStream(lockPath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 4096, FileOptions.DeleteOnClose); }
        catch (IOException) { return Conflict("Another update owns the destination lock or the lock could not be created."); }
        using (upgradeLock)
        {
            Stopwatch wait = Stopwatch.StartNew();
            for (;;)
            {
                if (Digest(target) != request.previous) return Conflict("The installed executable changed.");
                if (Digest(payload) != request.next) throw new IOException("Staged Room bytes changed.");
                try { File.Replace(payload, target, backup); replaced = true; break; }
                catch (IOException error)
                {
                    int code = error.HResult & 65535;
                    if ((code != 32 && code != 33) || wait.ElapsedMilliseconds >= 60000) throw;
                    Thread.Sleep(500);
                }
            }
            // The backup is the actual preimage, including a change racing the last digest check.
            if (Digest(backup) != request.previous)
            {
                if (Digest(target) == request.next) File.Replace(backup, target, displaced);
                return Conflict("Concurrent replacement detected. Recovery files remain in the staging directory.");
            }
            if (Digest(target) != request.next) return Conflict("Target changed after replacement. The original file was retained.");
            try { File.Delete(backup); }
            catch (IOException) { State("updated", "Verified replacement completed. Previous bytes remain in the staging directory."); return 0; }
            State("updated", "Verified replacement completed.");
            return 0;
        }
    }

    public static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--version") { Console.WriteLine("room-windows-upgrader/1"); return 0; }
        if (args.Length != 1) { Console.Error.WriteLine("Expected the Room staging directory."); return 1; }
        WindowsUpgradeHelper worker = null;
        try { worker = new WindowsUpgradeHelper(args[0]); return worker.Replace(); }
        catch (Exception error)
        {
            Console.Error.WriteLine("Room update: " + error.Message);
            if (worker != null)
            {
                try { worker.State(worker.replaced || File.Exists(worker.backup) || File.Exists(worker.displaced) ? "unknown" : "failed", error.Message); }
                catch (Exception statusError) { Console.Error.WriteLine("Could not record final state: " + statusError.Message); }
            }
            return 1;
        }
    }
}
