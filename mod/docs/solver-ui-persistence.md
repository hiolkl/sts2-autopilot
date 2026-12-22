# 外部求解器窗口状态持久化

代码归属：`CombatSolverUiPersistence.cs`，由 `McpMod.Initialize` 和主线程帧回调接入。

CombatSolver 0.50.1 的 Ctrl+F9 只修改内存中的 `_userHiddenFromShortcut`，原设置文件没有此项。MCP 使用独立的 `user://sts2_mcp_solver_ui.json` 保存 `Hidden`，不写外部求解器的设置文件，不替换其 DLL。

兼容层等待 CombatSolver 程序集加载，在主线程核对窗口类型、布尔字段和两个无参方法的签名。原窗口显示方法执行前恢复偏好；原快捷键成功切换后才保存。隐藏不影响战斗搜索或执行；战斗结束时窗口自动消失不会写成用户隐藏。没有历史偏好时保持外部求解器默认显示。

保存使用临时文件加替换。配置损坏时明确记录并停用该兼容功能，保留原窗口行为；写入失败时保留本次会话的显示选择并记录无法持久化。外部版本不再提供匹配接口时明确跳过，避免阻止MCP或求解器正常工作。外部更新若保留接口则继续适用；不保证任意未来版本兼容。

验证命令：

```powershell
dotnet run --project tests/SolverUiPersistence.Tests/SolverUiPersistence.Tests.csproj -c Release
dotnet build STS2_MCP.csproj -c Release --no-restore
```

测试使用真实Harmony挂钩和符合已安装接口的窗口夹具，不启动游戏。独立子进程验证隐藏/显示跨启动保留、同进程窗口重建、无效快捷键、损坏配置及写入失败。真实游戏中的渲染和键盘输入另需在下次启动验收。
