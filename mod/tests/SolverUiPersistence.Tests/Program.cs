using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using CombatSolver;
using STS2_MCP;

if (args.Length > 0)
{
    var messages = new List<string>();
    CombatSolverUiPersistence.Initialize(args[1], messages.Add, messages.Add);
    CombatSolverUiPersistence.InstallPending();
    SolverOverlay.Publish();
    switch (args[0])
    {
        case "toggle": SolverOverlay.ToggleVisibilityFromShortcut(); break;
        case "reject": SolverOverlay.AcceptShortcut = false; SolverOverlay.ToggleVisibilityFromShortcut(); break;
    }
    var visible = SolverOverlay.Visible;
    SolverOverlay.Recreate();
    SolverOverlay.Publish();
    Console.WriteLine(JsonSerializer.Serialize(new {visible, recreatedVisible=SolverOverlay.Visible, messages}));
    return;
}

var directory = Path.Combine(Path.GetTempPath(), "sts2-ui-persistence-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(directory);
try
{
    var path = Path.Combine(directory, "preferences.json");
    Equal(true, Run("probe",path).GetProperty("visible").GetBoolean());
    Equal(false, File.Exists(path));
    Console.WriteLine("PASS missing preference preserves the external solver default");

    var hidden = Run("toggle",path);
    Equal(false,hidden.GetProperty("visible").GetBoolean());
    Equal(false,hidden.GetProperty("recreatedVisible").GetBoolean());
    Equal(true,JsonDocument.Parse(File.ReadAllText(path)).RootElement.GetProperty("Hidden").GetBoolean());
    Equal(false,Run("probe",path).GetProperty("visible").GetBoolean());
    Console.WriteLine("PASS hiding persists across a fresh process and recreated overlay");

    var before = File.ReadAllText(path);
    Equal(false,Run("reject",path).GetProperty("visible").GetBoolean());
    Equal(before,File.ReadAllText(path));
    Console.WriteLine("PASS rejected shortcuts do not change the saved preference");

    var shown = Run("toggle",path);
    Equal(true,shown.GetProperty("visible").GetBoolean());
    Equal(true,shown.GetProperty("recreatedVisible").GetBoolean());
    Equal(true,Run("probe",path).GetProperty("visible").GetBoolean());
    Console.WriteLine("PASS showing persists across a fresh process");

    File.WriteAllText(path,"{broken");
    var corrupt = Run("probe",path);
    Equal(true,corrupt.GetProperty("visible").GetBoolean());
    Equal(true,corrupt.GetProperty("messages").EnumerateArray().Any(m=>m.GetString()!.Contains("disabled")));
    Equal("{broken",File.ReadAllText(path));
    Console.WriteLine("PASS corrupt preferences report failure and leave external UI usable");

    var readOnlyTarget = Path.Combine(directory,"a-file");
    File.WriteAllText(readOnlyTarget,"occupied");
    var unwritable = Run("toggle",Path.Combine(readOnlyTarget,"preferences.json"));
    Equal(false,unwritable.GetProperty("visible").GetBoolean());
    Equal(false,unwritable.GetProperty("recreatedVisible").GetBoolean());
    Equal(true,unwritable.GetProperty("messages").EnumerateArray().Any(m=>m.GetString()!.Contains("could not be saved")));
    Equal("occupied",File.ReadAllText(readOnlyTarget));
    Console.WriteLine("PASS failed saves preserve the current session and report the limitation");
    Console.WriteLine("6/6 passed");
}
finally { Directory.Delete(directory,recursive:true); }

static JsonElement Run(string operation,string path)
{
    var start = new ProcessStartInfo("dotnet") {RedirectStandardOutput=true,RedirectStandardError=true};
    start.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
    start.ArgumentList.Add(operation);start.ArgumentList.Add(path);
    using var process = Process.Start(start)!;
    var output = process.StandardOutput.ReadToEnd();
    var error = process.StandardError.ReadToEnd();
    if(!process.WaitForExit(20_000)) {process.Kill(entireProcessTree:true);throw new Exception("Child timed out");}
    if(process.ExitCode!=0)throw new Exception(error+output);
    return JsonDocument.Parse(output).RootElement.Clone();
}
static void Equal<T>(T expected,T actual)
{
    if(!EqualityComparer<T>.Default.Equals(expected,actual))throw new Exception($"Expected {expected}, got {actual}");
}
