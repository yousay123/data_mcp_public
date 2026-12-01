# 私有资源通道的删除边界及失败诊断

问题：新资源的命名空间证明被当作后续删除权限；处理阶段的外部操作未知又被归类为
投递失败。调用方可能误判为只需重发，状态查询还可能显示旧投递的成功分析。

## 修复

- 私有执行器在取凭据前拒绝删除命令、HTTP DELETE、批量删除路径，覆盖大小写、
  编码及尾斜杠。真实 HTTP 守卫重复校验，不依赖模型的参数或承诺。
- 官方 CLI v1.0.69 的创建快捷命令在指定非空初始字段时，会建替代表再删除默认表
  （`shortcuts/base/base_ops.go`）。该组合整体在凭据前拒绝；普通创建、建表和写入
  接口仍可使用，离线帮助保留，不替用户授权隐含删除。
- 失败 ACK 仅保存固定分类、合法整数 HTTP/provider code 和时间，不保存拒绝响应
  正文或消息，不产生成功 proof，不清 pending，不释放未知写入预留。
- unknown／未批准步骤不能接受后来送来的“成功 ACK”；已签名的 active 半提交恢复
  和相同 ACK 的幂等行为保留。
- 续办的外部操作未知保持固定错误码，标明处理阶段、未尝试消息投递。
- 状态查询保留历史投递，另列绑定身份、版本和 generation 的最新处理失败。排序使用
  逻辑回合起点，以请求投递记录为次级锚点；旧投递迟到更新不能掩盖新失败或覆盖新投递。

## 影响范围

仅私有插件通用资源工具及结果状态查询；不改变 SQL、分析、图形或文件能力，不修改
共享宿主。macOS/Linux、外层 Codex/Claude Code 经过相同私有执行与 HTTP 守卫。
单模型不会开放此私有工具通道；资源记录及缓存格式保留，新增诊断字段不授予权限。
旧未知记录不迁移、不清除，历史失败缺少的响应不能由补丁补出。

## 验证

指定围栏下执行 `node scripts/test-processing-safety.mjs`、
`node scripts/test-resource-operation-scope.mjs`、
`node scripts/test-private-lark-tools.mjs`、
`node scripts/test-private-lark-review.mjs`、
`node scripts/test-private-lark-transport-review.mjs`、
`node scripts/test-private-lark-delta-review.mjs`、
`node scripts/test-external-tool-policy-review.mjs`、
`node scripts/test-resource-audit-budget.mjs`，以及构建/validate。
均使用真实组件配假资源、工具及可控时钟，不执行真实模型或业务。

持久状态异常探针覆盖未知后 ACK 重入、诊断原子写前/后失败及换通道恢复、
旧 worker 晚失败与新回合成功交叠、旧投递迟到完成、generation ABA。
移除相关守卫应使行为回归失败。

完整 `test-delivery-state.mjs` 在本机报 `upload never started`；以原提交的服务代码
复跑相同夹具也失败，因此未把该套测试计入通过，未扩展修改该夹具。

## 加载边界

源码与现场安装分开。候选仅需替换受限插件的 MCP 服务 bundle，冷恢复目标会话；
不重启 daemon、不更新共享宿主、正式 single 或其他会话。真实资源尚未验收时
维持业务暂停。后续先进行受控只读资源确认，不执行删除、清理或未知写入重放。
