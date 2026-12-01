# 受保护会话的已登记资源只读核验

外层 `lark-cli` 的身份绑定入口会提供 CLI 凭据。受保护会话在该入口统一拒绝
凭据导出，连 `whoami` 的前置绑定也会拒绝。这不是需要个人 OAuth 的提示，不能
改 profile、改身份或另开脚本绕过。

## 允许的入口

双模型注册 `inspect_registered_resources_for_user`，不接受参数。普通投递状态
查询仍保持无网络语义。仅在本人明确要求只读核验后调用新工具一次；当前 Gateway
必须提供真实 human/app/session/turn，私有通道必须是该应用的 bot 身份。

该入口复用现有私有 broker → 只读执行器 → 隔离 Lark CLI → 飞书接口，不启动结果
模型、不查 SQL、不调用公开凭据导出接口。租约核验当前宿主身份、冻结应用和 bot
模式；CLI 回执的 bot identity 与资源 ID 再校验。无需外层 whoami。

资源来自当前结果 owner/version/generation 的已验签创建记录和 ACK。只读取精确
Base、已确认创建的表、以及未知操作涉及的表；没有调用方指定 ID、路径或命令。
存在多个匹配操作、缺签名、owner/brand 不符、等待中版本或 checkpoint 改变时停止。
不读取记录，不修改或结清 pending/unknown，也不把安全定位收据当执行授权。

## 输出边界

只返回上下文绑定/私有执行绑定、固定资源角色、存在性、返回字段数量、供应商明确
给出的记录计数及固定错误码。字段名、记录内容、原始响应、凭据和资源路径不返回。
当前官方 CLI 成功 envelope 没有 HTTP status，明确返回 null；不猜 200。平台拒绝
不等于资源不存在，不自动重试。权限错误仅允许官方读取元数据确认的四种 scope
名称，未知字符串仅计数，不复制原文。

## 验证与加载

指定围栏下执行 `node scripts/test-registered-resource-inspection.mjs`，覆盖真实
broker/执行器配假凭据和 CLI、精确 GET、签名/owner/brand/revision、等待中变更、
受保护 payload 不解码、未知 journal 保留、错误及敏感字符串投影。
`test-model-modes.mjs` 验证双模型注册、单模型隐藏、无私有能力拒绝及任意参数拒绝。
构建、validate 和现有 helper IPC 回归另行执行；不跑真实模型或资源 API。

源码构建与安装分开。仅更新受限插件必要 bundle/skill，并冷恢复目标会话；公共宿主
凭据 API、正式 single、其他会话和所有旧未知记录保持不变。加载成功只证明通道就绪，
实际资源状态必须由下一真实用户轮的只读回执确认，业务写入继续暂停。
