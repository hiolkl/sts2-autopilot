# 贡献指南

1. 提交前请确认未包含本机绝对路径、Steam 用户 ID、API Key 或受版权保护的游戏原文/反编译产物。
2. `agent/` 改动请先运行 `npm run typecheck`。
3. `mod/` 改动请确保 `dotnet build mod/STS2_MCP.csproj -c Release` 通过，且不要提交 `bin/`、`obj/`、`out/`、`*.log` 与备份目录。
4. 提交信息建议使用 Conventional Commits：`<type>(<scope>): <summary>`。
