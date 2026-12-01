# 双模型的私有飞书工具通道

macOS 和 Linux 都可以使用私有插件的 `botmux-user` 授权适配。外层编排仍可使用 Claude Code 或 Codex；内网执行器通过同一 `lark_cli` 动态工具选择普通 CLI 命令，不增加多维表格业务 API、业务模板或固定字段协议，也不需要在 botmux 增加 `protectedLarkCli` RPC。

调用路径：内网执行器 → 私有插件父进程 → 私有授权 helper → 已安装的原生 `lark-cli`。结果只回该内网任务，外层仍只得到受控投递收据。表格、字段和记录继续由现有 CLI 创建、读取、修改；其权限来自提问人。

## macOS / Linux 的授权适配

私有 helper 复用既有 host 的 `resolveBoundLarkUserCredential`、严格按 app/open_id 的 `resolveUserToken`、授权状态和策略函数。遵循该 bot 已有的本地/平台凭据来源选择，不使用主人兜底或机器登录，不扫描其它用户的授权文件。helper stdout/stderr 不转给模型或 MCP 协议；短票仅走父进程私有 IPC，并仅交给隔离的 CLI 进程。

运行时不导入可写 checkout。部署时将上述现有公开代码及 JS 依赖打包为一个版本化库，放在已被宿主隔离的插件 `private/` 目录，文件只读、文件名包含全内容 SHA256。helper 在导入前检查目录、文件所有权/权限、符号链接、硬链接、读前后元数据和全文件哈希。后续 Mac 部署可以使用发布时生成的兼容库副本，不依赖目标机器上存在 checkout/dist，也不要求 Linux 的 fd 机制。

在持有对应版本公共 JS 模块的构建机执行以下部署准备命令。此步骤只读取公开代码，不读取授权文件；输出是非秘密配置：

```bash
node botmux-plugin-data-mcp/scripts/prepare-botmux-user-library.mjs \
  --module-root /path/to/compatible/botmux/dist \
  --private-dir /path/to/plugin/private \
  --registry /path/to/botmux/bots.json \
  --cli-binary /path/to/installed/native/lark-cli \
  --app-id cli_ALLOWED_APP
```

生成的库文件应与其输出配置一同部署。将输出 JSON 作为字符串放入插件已有宿主私有描述文件 `private/mcp.json` 的 `server.env.DATA_MCP_PRIVATE_LARK_CONFIG`。字段示意：

```json
{
  "version": 1,
  "authSource": "botmux-user",
  "libraryFile": "botmux-user-library-<sha256>.mjs",
  "librarySha256": "<sha256>",
  "registryPath": "/path/to/actual/botmux/bots.json",
  "cliBinary": "/path/to/installed/native/lark-cli",
  "allowedAppIds": ["cli_ALLOWED_APP"],
  "brand": "feishu"
}
```

这份配置不包含密码、访问票据或刷新票据。`privateHome` 由宿主注入的 pluginHome 在插件内部确定，不接受工具参数或 JSON 覆盖。显式固定 `registryPath`，不在配置文件失效时切换到另一份 bots.json。库文件不应被覆盖更新；生成新版本和哈希后再切配置。

已有的 `platform` + protected capability/fd3 接入仍可用于符合既有隔离条件的 Linux 部署；它不是 macOS 的前置条件。不要将平台模式的机器票据放入进程环境；该模式仍只能从原有受保护 fd 获取配置。

## 身份、权限及生命周期

仅接受 Gateway 注入的当前真人 app/open_id/union_id/session/turn。`botmux-user` 模式要求既有 receipt-only 宿主能力；平台 fd 模式另要求既有 verified-human principal 和 capability。普通业务参数不能指定执行人。单模型不启用此私有通道。

通道实现不以所有使用者预先开通全部权限为前提；不做一揽子 scope 门禁。按实际操作使用现有授权，服务返回缺权限时，向使用者说明受影响操作和服务明确返回的 scope，由使用者开通后再继续。不要推测缺失权限或改用其它身份。

应用侧开通用户 API scope，与本人 OAuth 票据实际授予 scope，是两层检查。需要补权时，必须由本人在对应 bot 的真实回合触发既有 `botmux auth request`，授权入口由宿主私发本人，不能由其它 bot 消息冒充真人触发，也不能把授权链接发到群里。按已确定的操作一次申请所需权限；不要切换成 bot 或主人身份。例：创建、读取和修改多维表格通常需要相应的 `base:app:*`、`base:table:*`、`base:field:*`、`base:record:*` 用户权限；不因“读写”请求申请删除权限。

CLI 的 `--as user` 是私有包装层的执行人选择；原生版本若不提供该标志，包装层只通过其正常用户凭据环境选择身份，不把不支持的标志转交原生 CLI。`--as bot`、其它 profile、凭据发行/修改操作仍被拒绝。只允许 authen 下精确的 GET user_info 作为本人身份读取，其它凭据路由仍拒绝。

取消、新回合、helper 失联、授权撤回、配置变更或原绝对截止会撤销 lease。Linux 使用 bwrap 父死保护，macOS 由独立 guardian 监视父进程及截止并清理工具进程组。helper 也随私有父进程退出，不留下授权服务后台任务。

CLI 使用独立 HOME 与 OS 沙箱，只有系统资产、原生 CLI 和本次冻结的文件可读。中间文件位于已有受保护结果目录下的 tool-scratch，不回退宿主通用 /tmp；清理不碰活动目录。记录意图仅含固定状态和时间，不含参数、数据或票据。同 call ID 的一致重放复用结果、冲突拒绝；未知/半写结果停止且不自动重复，超窗也不能重启可能已产生外部效果的任务。

`data_mcp_identity_probe.privateToolChannelReady` 只表示当前受控通道可调用，不证明本人已同意全部业务 scope。`scripts/check-private-lark-access.mjs` 是受信宿主的只读身份/授权检查：按明确的当前请求人真实邮箱解析目标应用身份，读取本人 user_info，并只输出固定状态及 scope 名，不创建或写入业务表。

## 配置切换和验收

单/双模型保持 `DATA_MCP_MODEL_MODE=single|dual` 配置切换，不增加对话式切换入口。上线显式配置 `dual`，明显问题时由宿主人工切 `single` 并重载，不自动降级；旧保护结果不能因切换而开放读取。

macOS 已用真实现有授权完成本人 user_info 读取和身份匹配检查，并验证实际业务会话沙箱无法读取库/描述文件或写入 private 目录。组件检查和只读身份检查不等于多维表格业务验收；本人补齐所需 scope 后，由真人发起原业务案例验证创建、读取和修改。没有使用合成业务表格冒充真实验收。

## 外部副作用未知时恢复

外部工具在调用前写入独立、持久的执行租约。租约按当前用户/app/session绑定，跨任务、结果generation与进程重启保留；不把未知状态写回业务结果，也不因新结果或本地文件完成而清除。并发领取使用独占锁，旧generation在授权等待和实际执行期间继续核对结果版本。遗留锁和损坏状态失败关闭，不自动重试写入。

旧版本未知失败从同绑定的安全失败审计与交付收据保守迁移，后续仅本地完成的收据不能覆盖之前的未知副作用。存在未决状态时，continue只重新加工已有受保护结果，不向内网任务注册外部工具；原有OS网络/凭据隔离继续生效。本地文件可正常生成和受控投递，但整体分析状态仍明确标为外部操作未确认。

执行意图里的completed仅表示进程退出。新记录额外保留固定风险类别、退出码和标准数值provider code，不记录命令参数、数据正文或票据。历史记录没有这些信息时，不推断具体失败命令、资源是否存在、部分记录数或文件曾经是否生成；不得据can_continue或附件为零推断没有写入。
