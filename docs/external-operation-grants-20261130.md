# 外部未决保留与独立新资源操作

实现分支 `fix/external-operation-grants-20261130`，起点为独立基线 `5a08582`，已确认包含当次远端 main `33eaf58`。本轮只交付源码和候选构建，没有更新安装或执行业务。

## 现在的行为

旧 external-effects journal 保持原样。旧操作结果未知时，可信只读工具仍可诊断；新的写操作必须由宿主生成登记，经当前真人批准后，只能作用于本次实际创建 ACK 确认的新资源。模型不能选择操作 ID、批准事实、资源归属或 ACK。新任务完成不会清除旧未知，也不会自动将整体 degraded 改为 completed。

正常无旧未决的通用路径不变；单/双模型配置、业务分析、代码、图表、指标及输出形式不增加专用限制。

## 实际接线

1. 复用已有 private Lark broker、现有凭据解析与私有 helper IPC；最新配置显式选 `resourceIdentity=bot`，查询仍保持真实提问人的数据身份。新增 confirm/check RPC 不输出凭据，也不新建 OAuth 路径。
2. helper 调用版本冻结的宿主库。宿主通用确认客户端走既有鉴权 daemon IPC；daemon 从真实当前 turn、worker、app/session 派生身份并复用既有 Ask 卡片，锁定本人。普通模型连接不能访问这个入口。没有采用 MCP elicitation 或模型侧 accept 作为授权。
3. 仍执行官方 Lark CLI 的业务实现。候选原生包装程序固定 `github.com/larksuite/cli@v1.0.69`（commit `4e44e51beff0a8081714de0fe8747a2b1b7c2b9e`），只接入官方 Credential/Transport/Platform 扩展。有旧未决时，每次实际 HTTP 请求在发送前通过 fd3 私有控制通道；真实响应在 CLI 格式化、jq 过滤前登记。
4. 宿主登记绑定人、app/session/turn、结果 generation/version、平台来源、命令/HTTP 方法/URL及请求体 SHA256。写前落盘 pending，真实 ACK proof 与签名 record 落盘后才结算。响应丢失、无效 ACK、HTTP 失败、取消或超时不得盲目重放。
5. 首个受支持的资源适配声明官方 Base v3 创建及其 tables/fields/records/views 归属。创建后仅允许同一真实 Base 命名空间；跨 Base、任意权限分享及未知资源语义保持拒绝；机器人模式仅允许将同一新 Base 转交当前真实提问人的 app-scoped open_id，保留机器人 edit 权限并移至新所有者空间。真实转交 ACK 后进入 transferred 终态，后续写入拒绝。可用新可信提供方元数据扩展，不从模型给出的 JSON 猜资源权限。

这不是在 botmux 内重做多维表格 API。公共宿主补丁只提供通用的当前真人确认能力；Base 实现仍来自已有 CLI，资源安全适配放在私有插件。

## 凭据、容量与恢复边界

- 根据后续明确要求，飞书资源操作选择机器人创建、写入后转交本人，和生产单模型使用同一通用 CLI/API。通过宿主私有配置 `resourceIdentity=bot` 显式选择；默认 user 保留兼容，不自动回退或切另一应用。
- Bot lease 先核验当前真人，再复用宿主现有 SDK 的当前应用 tenant_access_token；不调用个人 OAuth resolver/token/authState，不把 app_secret 交给子进程。所有者来自本应用当轮可信身份，不按姓名或生产应用的 open_id 推断。
- 用户模式以同一私人 lease 的真实 scope 快照做官方 CLI 预检；缺快照时失败关闭。机器人 TAT 没有个人 OAuth scope 快照，沿用官方 CLI 的应用权限校验，由平台实际响应确认是否允许；不伪造 granted scopes，也不为此要求新增个人授权。两类 token、平台来源、当前 app 严格分开，不互相兜底。缺确认能力或固定哈希程序时，旧未决下的新写入仍拒绝。
- API 的真实权限、应用后台已开通权限和当前人的授权是三件事。官方版本定义不证明现场应用已授权；本轮没有申请、读取或变更真实授权。
- 独立审计预算 `DATA_MCP_RESOURCE_AUDIT_MAX_BYTES` 默认 50 MiB；每次写前预留 13 MiB，覆盖最大 8 MiB 响应的 base64 proof 与登记开销。这是物理容量控制，不限制业务行数、指标或图形。
- 未知写入保留预留。签名终态的取消或完成预留可在同 turn、新 channel、跨 turn 恢复；崩溃在 proof/record/释放预留任一步都不据此重新发起 HTTP。UUID 预留名不复用，延迟清理不能删除新操作预留。无证明的未决不能靠清缓存解决。
- macOS 使用现有 sandbox-exec + 私有 supervisor；Linux 使用现有 bubblewrap 并保留专用 fd。macOS arm64 已跑真实隔离进程组件；其他平台构建不等于运行验收。

## 可重复验证

以下均使用真实组件配假工具、假资源/时钟，不运行真实模型、SQL、HTTP或业务样本：

```sh
# 在 botmux-plugin-data-mcp 目录；围栏路径指向所属宿主源码。
bun /path/to/botmux/scripts/fenced-run.ts -- node scripts/test-operation-components.mjs
bun /path/to/botmux/scripts/fenced-run.ts -- node scripts/test-native-lark-fd-handoff.mjs build/guard-component.test
bun /path/to/botmux/scripts/fenced-run.ts -- node scripts/test-native-lark-preflight.mjs build/native-guard/darwin-arm64/lark-guard-darwin-arm64
bun run build
node scripts/validate.mjs

# 宿主源码
bun run test -- --run test/protected-tool-confirmation.test.ts test/protected-tool-confirmation-client.test.ts
```

16 项私有组件套件通过；宿主 9 项测试通过。scope/store、真实 helper IPC、真实隔离进程/fd3、官方 CLI 缺权限预检均有行为覆盖；真实 helper IPC 9 项通过，含机器人不调用个人 token；Go provider 覆盖 TAT/UAT/当前 app 绑定。确认客户端以假 discovery/鉴权 IPC 连接真实确认服务，未使用真实 HTTP。模型模式测试仅检查注册/路由及拒绝行为，没有模型产物测试。

持久状态复核发现并修复两项 P2：批准等待异常泄露预留，以及终态落盘后释放中断泄露预留。取消、ACK 半提交、跨 turn 清理均用真实组件复验；unknown 记录和旧 journal 逐字节不变。取消清理、容量判断、receipt 恢复、跨 turn 恢复四项守卫变异均咬红。新增 owner 绑定、transferred 终态、模式绑定及真人检查另四项变异均咬红；转交并发、ACK 未知和 proof/record 半提交恢复均通过。

## 源码与安装范围

私有插件源码在本仓库；公共宿主的通用补丁单独放在 `docs/patches/botmux-protected-tool-confirmation.patch`，对应可维护宿主源码，未混入宿主已有其它未提交修改。

候选文件只在插件 `build/` 和隔离宿主构建目录，不进入 Git，不覆盖安装。后续实际加载至少涉及：宿主通用确认 route/client/service、冻结用户库、受限插件 bundle/helper、固定哈希原生程序及私有配置；必须保留原精确 plugin/session 双守卫和 receipt-only 边界。仅重载 Gateway 不足以启用新 daemon route，不能宣称单会话重载就能加载全部改动。

共享宿主部署范围需另行明确；本轮不重启 daemon、不改正式 single 包、不扩大机器人级启用范围。应用实际权限、真人确认卡、成功创建/分批写入/转交及最终链接仍需现场验收；旧 Base 仍未知，7天写表业务尚未完成。

候选已完成 darwin/arm64、darwin/amd64、linux/amd64、linux/arm64 构建；仅 macOS arm64 运行了实际隔离进程组件。宿主完整 build 在隔离源码副本执行，通过类型、资源及产物审计；没有写 live dist。
