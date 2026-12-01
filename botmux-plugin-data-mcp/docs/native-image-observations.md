# 内网图片链路安全观测

内网执行器沿用 CLI 的普通 `view_image` 工具，显式启用该功能。
Python/绘图库检查和实际看图由内网智能体自行完成；没有专用图表执行器、
固定系列数量或额外模型审稿阶段。数据核对复用原输入，不为校验重新查询。

现有数值审计白名单增加以下计数，随当前 task 的原有审计和状态投影传递：

| 字段 | 可证明的范围 |
| --- | --- |
| `nativeImageToolRequestedCount` | 已完整观察到模型输出的 `view_image` 调用请求，按 call ID 去重；不代表工具已经执行 |
| `nativeImageViewEventCount` | CLI 完成的 `imageView` 事件数，按 item ID 去重；不包含未产生事件的失败调用 |
| `nativeProviderImageRequestCount` | 私有代理已解析的带图片内容请求数；路由/网络守卫可能仍拒绝 |
| `nativeProviderImagePartCount` | 这些请求的结构化 `input_image` 部分总数，包含重复历史；不等于唯一图片数 |
| `nativeProviderImageDispatchedCount` | 通过既有网络守卫并交给上游传输的带图请求数；不代表服务已接收 |
| `nativeProviderImageCompletedCount` | 带图请求出现既有 SSE 完成终态；HTTP 200 本身不计成功 |
| `nativeProviderImageFailedCount` | 带图请求出现固定失败终态或传输明确失败 |
| `nativeProviderImageUnconfirmedCount` | 带图请求被取消、截断、无完成终态或返回 incomplete |
| `nativeProviderImageInFlightCount` | 观测时尚未结束的带图请求数 |

只扫描 Responses 的 message content 和 function-call output 内容数组。
不扫描文本中伪装的 JSON、工具参数或其它业务对象，不导出图像、URL、路径、
调用 ID、参数、响应内容或凭据。旧审计没有这些字段时保持未知，不回填零值。
这些计数不能证明查看的是最终交付图片，不能证明服务实际理解图像，
也不能证明指标完整、映射正确或视觉效果合格。文件哈希一致亦不能替代这些检查。

改动只涉及私有 Data MCP 包。构建后的 `result-agent/worker.js` 提供指引与观测；
`mcp/server.js` 包含同一数值白名单，负责将新增计数写入现有审计/状态。
仅更新 worker 会使仍在运行的旧 MCP 服务过滤掉新增计数。无需修改公共宿主，
也不需要改变身份、网络、资源权限、ACK、journal 或任务完成判定。
