using System;
using System.Threading.Tasks;

namespace STS2_MCP;

internal static class MerchantPotionSequence
{
    public static async Task RunAsync(Func<bool> isCurrent, Func<bool> inventoryOpen,
        Action closeInventory, Func<Task> waitForClose, Func<Task> beginTargeting,
        Action confirmTarget, Action cancelTarget, Func<Task> waitForConsumption)
    {
        if (!isCurrent()) throw new InvalidOperationException("Merchant potion page changed");
        if (inventoryOpen())
        {
            closeInventory();
            await waitForClose();
        }
        if (!isCurrent() || inventoryOpen())
            throw new InvalidOperationException("Merchant inventory must be closed before potion targeting");
        try
        {
            var targeting = beginTargeting();
            if (!isCurrent()) throw new InvalidOperationException("Merchant potion page changed during targeting");
            confirmTarget();
            await targeting.WaitAsync(TimeSpan.FromSeconds(2));
            await waitForConsumption();
        }
        catch
        {
            cancelTarget();
            throw;
        }
    }
}
