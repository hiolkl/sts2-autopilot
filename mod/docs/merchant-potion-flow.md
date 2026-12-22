# 商人药水与货架状态

代码职责：`McpMod.StateBuilder.cs`、`McpMod.MultiplayerState.cs`、`McpMod.Actions.cs`、`MerchantPotionSequence.cs`。

读取普通商店或假商人状态不打开货架。`shop.inventory_open` 为真实开关状态，UI未就绪时为null；需要查看货架时显式调用已有 `open_shop`。`merchant_potion_in_progress` 表示商人药水动作仍在处理。

`use_polluted_potion_on_merchant` 保留真实药水栏位和普通商人/假商人的区别。动作通过货架返回按钮关闭货架，等待关闭动画，重新核实房间、药水和商人目标后，走 `NPotionHolder.UsePotion()`、`NTargetManager.OnNodeHovered()` 与原生选择输入确认。不能用商人按钮的 `ForceClick()` 代替目标确认，后者会发出打开货架信号。可用性取药水模型和玩家状态，不访问可能尚未创建的药水弹出菜单。

HTTP动作成功表示请求已接受；药水消耗仍由原生行动队列执行。处理期间拒绝打开货架和购买，等待原瓶从栏位移除后释放动作锁。页面失效、目标拒绝或等待超时时取消本次瞄准；不再次投掷、不伪造金币或战斗收益。目标选择超时2秒，消耗回执最多等待5秒；执行端仍需读取真实药水、金币和房间状态。

回归入口：`dotnet run --project tests/MerchantPotion.Tests/MerchantPotion.Tests.csproj -c Release`。独立检查关闭与等待顺序、已关闭状态、页面变化、关闭失败、目标拒绝及目标超时，不替代Godot内的实际投掷验收。
