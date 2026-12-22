归属：`McpMod.MerchantPlanning.cs`、`MerchantSequencePlanner.cs`、`McpMod.StateBuilder.cs` 与 `STS2_MCP.csproj`。

## 连续商店预测

普通商店的 `sequence_prediction` 在克隆的随机数、遗物池、牌组和临时货架上展开购买顺序。结果包含商品定义表、连续方案、逐步价格与金币、补货结果及购买前后的随机状态指纹。每个前缀都是可结束购物的方案；有选择目标或未覆盖机制时以 `reassess` 标明边界。

预测器按首笔购买轮流展开，各分支独立更新货架、去重池和新取得的折扣。只按可购买性与预算排除动作，不使用卡牌强度评分。相同完整预测状态合并；默认最多192个方案、6步，分支之间检查200毫秒搜索预算，命中限制标为 `bounded`。搜索结果按库存、随机状态、牌组、遗物、金币和预测配置缓存。

补货实现链接 `../StS2.RandomForeseer-main/RandomForeseerCode/OutOfCombat/MerchantRestockPrediction.cs`。该文件在 `STS2_MCP_MERCHANT_PREDICTION` 下编译为 MCP 内部的 `MerchantRestockOracle`，复用同一随机选择代码，并返回原始价格和具体模型。C# 编译使用 `latest`，原生私有接口由 Publicizer 暴露。更新这一功能只需新的 MCP DLL，现有 RandomForeseer DLL不随更新包替换。

克隆入口只复制数据；不调用购买、金币扣除、发现记录或原生库存填充操作。可选预测 API 缺失时返回 `unavailable`，普通货架仍可导出。当前假商店不具有普通商店补货语义，保持原有计划执行。

## 执行契约

模型以 `购物方案：编号` 引用一个完整原始方案，选择行仍填写该方案首步对应的当前候选编号。执行端保存具体商品、价格、金币及随机前置，允许同一槽位连续购买不同商品；后续候选序号变化不改变购买目标。

每次成功购买后核对补货、金币和随机状态；一致才执行下一步。价格或结果失配则取消剩余计划并重新比较；末步也须核对实际结果后离店。`reassess` 不假定未模拟的选择或遗物效果已经完成。

## 验证与加载

`dotnet build STS2_MCP.csproj -c Release --no-restore` 编译主模块；`dotnet run --project tests/MerchantSequence.Tests/MerchantSequence.Tests.csproj -c Release` 验证分支独立、同槽补货、折扣、预算、覆盖边界与坏分支隔离。测试不启动游戏。

构建输出不会自动覆盖游戏中的 Mod。替换 MCP 后需重新加载游戏；Neighbor 的方案解析及执行端也须加载对应代码。真实购买后的随机状态匹配仍需游戏内验收。
