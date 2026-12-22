using STS2_MCP;

int checks=0;
async Task Run(bool open, bool changed=false, bool stuck=false, bool reject=false, bool timeout=false)
{
    var events=new List<string>();bool current=true,canceled=false;
    var completion=new TaskCompletionSource();
    var work=MerchantPotionSequence.RunAsync(()=>current,()=>open,
        ()=>{events.Add("close");if(!stuck)open=false;},
        ()=>{events.Add("wait");if(changed)current=false;return Task.CompletedTask;},
        ()=>{events.Add("target");return completion.Task;},
        ()=>{events.Add("confirm");if(reject)throw new InvalidOperationException("target rejected");if(!timeout)completion.SetResult();},
        ()=>{canceled=true;completion.TrySetResult();},
        ()=>{events.Add("receipt");return Task.CompletedTask;});
    try
    {
        await work;
        if(changed||stuck||reject||timeout)throw new Exception("Unexpected success");
        var expected=events.Contains("close")?new[]{"close","wait","target","confirm","receipt"}:new[]{"target","confirm","receipt"};
        if(!events.SequenceEqual(expected)||canceled)throw new Exception("Invalid merchant potion sequence");
    }
    catch(Exception error) when(error is InvalidOperationException or TimeoutException)
    {
        if(!changed&&!stuck&&!reject&&!timeout)throw;
        if((changed||stuck)&&events.Contains("target"))throw new Exception("Targeting began before a valid closed inventory");
        if((reject||timeout)&&!canceled)throw new Exception("Failed targeting was not canceled");
    }
    checks++;
}
await Run(true);
await Run(false);
await Run(true,changed:true);
await Run(true,stuck:true);
await Run(false,reject:true);
await Run(false,timeout:true);
Console.WriteLine($"{checks}项商人药水流程检查通过");
