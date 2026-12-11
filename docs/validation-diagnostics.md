# SQL 预检失败诊断

预检失败不等于数据源不可用。校验仍使用当前可信调用人的身份和原有权限边界；
错误处理不执行授权、不修改 SQL、不自动重试，也不把校验成功当成业务结果正确。

## 分类及处理

| 问题码 | 例子 | 处理 |
| --- | --- | --- |
| `sql_error` | `NO_COMMON_TYPE`、`UNKNOWN_IDENTIFIER` | 核对类型、字段和语法，修正后重新校验；不原样重试 |
| `permission_denied` | `ACCESS_DENIED` | 核对当前用户权限；完成正常授权流程后重新校验 |
| `resource_limit_exceeded` | `MEMORY_LIMIT_EXCEEDED` | 检查规模、关联和聚合开销；不原样重试 |
| `resource_limit_exceeded` | `TOO_MANY_SIMULTANEOUS_QUERIES` | 等待并发下降后重新校验；避免连续重试 |
| `datasource_unreachable` | 连接异常 | 检查网络、地址和服务状态后重新校验 |
| `datasource_timeout` | 预检读超时、连接超时 | 检查链路、负载和查询开销后重新校验；不原样连续重试 |
| `datasource_error` | 未分类的 HTTP 错误 | 原因未确定，关联请求查 CK 或代理日志；不默认建议重试 |
| `internal_error` | 预检内部异常 | 由维护方关联审计排查 |

`retryable=true` 仅表示连接恢复或并发下降后可以重新校验，不触发自动重试，
也不保证下一次成功。金额条件的修正应遵循字段含义及业务精度，不统一转换为 Float64。

## 安全返回与审计

查询级预检错误在 issue 中附带可用的结构字段：

- `failure_stage`：固定为 `query_access_probe`。
- `probe_query_id`：服务端生成的 `metadata_probe_query_` 加 32 位随机十六进制串，
  与提交给 CK 的 query_id 一致，可用于关联审计和 CK 日志。
- `http_status`、`ck_error_code`：有界整数；无法识别时不补猜测值。
- `ck_error_name`：受控的已知 CK 错误名；未知名称不回显。
- `retryable`：按错误类别确定，SQL、权限、内存及未知错误为 false。
- `elapsed_ms`：用单调时钟记录的预检耗时，用于区分快速失败和长时间等待。

后端审计的 `probe_diagnostics` 记录这些结构字段及问题码，不记录 SQL 字面量、
原始驱动报错或连接串。它提供跨层关联证据，不保证 CK 日志已启用、尚在留存或请求已到达 CK。

插件使用固定安全文案，并保留通过字段白名单、类型、范围和格式检查的诊断值。
已知校验错误在单模型、双模型及仅收据模式下提供相同的安全处理建议；
仅收据模式仍不返回表字段、原始异常、业务数据及任意未知错误码。
未知问题类沿用通用失败形态。成功校验、查询结果隔离与身份校验不变。
仅收据模式过滤问题类或达到条数上限时，`omitted_issue_count` 表明还有多少条
未返回；多条问题不能被折叠成某个单一错误原因。

受控原文留存属于独立运维能力，本变更不自动采集原始正文或节点响应头。
代理自行产生的错误可能不进入 CK，节点日志按节点分开且存在刷盘延迟、开关和
留存限制。HTTP 状态、CK 数字码、预检 ID 和耗时是关联线索，不保证能恢复根因。
若后续增加原文留存，须明确受控日志目的地、访问权限、脱敏及保留策略，
不能直接把含 SQL 字面量的原文加入现有 stderr 审计或模型返回。

后端和插件需配套更新，旧插件仍可能裁掉新后端的诊断值。变更不要求增加
`diagnostic_case` 等 DLC 专用案例字段，也不透传原始异常来替代结构诊断。

## 验证

后端用独立合成的 HTTP 异常验证 SQL、权限、资源及未知错误分类，并验证预检 ID
在响应和审计中的一致性。插件用独立构造的响应及敏感标记验证安全字段保留、
恶意值拒绝和原文隔离，覆盖源码及编译后的 RPC 路径。

```sh
python -m pytest tests/test_sql_guard.py tests/test_service.py -q
cd botmux-plugin-data-mcp
bun run build
bun run test:validation-diagnostics
```

测试进程应处于临时 HOME 和会话隔离环境，不连接真实数据源、不加载真实用户凭据。
