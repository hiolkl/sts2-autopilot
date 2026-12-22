代码归属：`McpMod.MapRouteDrawing.cs`、`McpMod.Screenshot.cs`。

# 原生地图路线标记

`POST /api/v1/singleplayer/map-screenshot` 可携带选定路线；未携带正文时沿用官方地图分享。

```json
{
  "run_session_id": "run-current",
  "seed": "CURRENT_SEED",
  "act": 1,
  "route": [{ "x": 2, "y": 1 }, { "x": 3, "y": 2 }]
}
```

在主线程核对单机、种子、运行会话、幕、节点存在与路径相连，再使用 `NMapDrawings.BeginLineLocal`、`UpdateCurrentLinePositionLocal`、`StopLineLocal` 绘制。点位取地图节点的实际变换坐标，随后调用官方分享。绘图期间或战斗中拒绝请求；过期排队请求不绘制。

同一场景内重复分享同一路线复用笔迹；改线只移除本模块本次运行持有的旧线，不清空用户手绘。重新加载游戏后，存档中已保存的笔迹由游戏恢复，本模块不认领或删除它们。

带路线的成功响应返回 `X-Sts2-Run-Session`，客户端必须核对。路径或身份不符返回错误，不生成带错误标记的图片。接口不会选择地图节点、开始战斗或切换房间。
