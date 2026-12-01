# 私有执行失败诊断

问题：私有HTTP守卫只回复allowed=false，官方CLI可能将该拒绝包装成网络类退出4。
原工具账本只保留risk/exitCode，丢失首个拒绝阶段，不能凭退出4推断网络或权限故障。

## 改动范围

- control在原拒绝响应前投影固定码和resource_begin/resource_ack/authority等阶段；
  不改变fd3响应、HTTP授权、签名ACK、DELETE拒绝或pending/unknown状态。
- 执行器分别记录预检、凭据、传输异常及CLI结果。参数解析使用Error子类型提供固定
  kind，保留原拒绝与私有文案，不通过动态错误文本猜类型。
- CLI退出类、明确JSON错误envelope与宿主守卫来源分开。exit4只是CLI网络类；exit3
  混合认证/授权/配置，缺少明确envelope时分类unknown。缺码不猜平台权限或token问题。
- --jq及非JSON输出不用于推断平台错误。错误正文、提示、scope原文、命令、URL及
  路径后缀、请求/响应body、凭据、字段和业务值均不进入诊断。
- 诊断独立保存到active-results-v1/tool-diagnostics，原tool-intents目录及marker不变。
  每次宿主attempt有独立ID，同一call重入不会覆盖前次首因。只保留首条及最近8条固定
  事件和总计数，按当前真人/app/session/turn摘要及可用结果版本绑定；不构成执行权限。
- 诊断目录不安全或写入失败时不能放宽拒绝，也不修改原调用结果。它是诊断记录，不能
  用作写入未发生的证明、ACK替代或重试依据。原签名资源账本仍是副作用证据。

源码涉及私有control、executor、broker、参数解析器及诊断helper；无需改飞书API、
共享宿主、原资源状态机或内网worker。构建后只需替换受限插件MCP服务bundle，冷恢复
目标会话以加载。安装前记录哈希与回退文件，检查正式single、配置和旧账本保持。

## 验证

所有命令在指定fenced-run中执行，均为真实组件配假工具/ACK/时钟：

```
node scripts/test-operation-components.mjs
node scripts/test-private-tool-diagnostic-mutations.mjs
node scripts/test-processing-safety.mjs
node scripts/build.mjs
node scripts/validate.mjs
```

19组组件通过。新增覆盖守卫拒绝先于CLI网络类结果、权限/参数错误、缺码unknown、
exit3歧义、过滤输出、预检/凭据失败、HTTP403 ACK仍unknown、诊断写入失败不放行、
首因保留及同call跨attempt隔离。5项定向变异均咬红。
独立异常探针覆盖人工取消、并发同call仅执行一次、原marker字节与旧unknown不变、
诊断目录故障；6项独立变异均咬红。未执行真实模型、业务SQL或资源API。

## 诊断与后续操作的边界

诊断只解释已有调用，不触发业务恢复，不代替当前真人授权、资源签名ACK或防重放检查。
后续操作以用户最新明确的任务范围为准；不把某次个案的读取、对账或恢复步骤固化为
所有任务的必经流程。已成功的写入不重复，未知副作用不据诊断清除或盲目重放。
缺失的历史错误信息保持未知，不能用新诊断回填。具体维护记录和验收状态单独留档。

## 结构化权限与参数字段补充

结构化CLI错误现在可保留missing_scopes，或平台permission_violations中明确的
 action_scope_required.subject；只接受官方v1.0.69公开scope目录中的名称。目录来自
 scope_priorities.json（原1139项、去重1136），是诊断词汇，不申请、推荐或授予权限。
未报告/未识别名称为null并记录计数，不把空名单解释为不需权限，也不回填旧记录。

参数只取错误结构中的param/params[].name，且必须同时匹配本次可信CLI帮助的静态旗标
与公开静态键目录；只保存无值键，拒绝字段路径、动态业务字段和未知键。私有解析器的
参数错误只传已识别静态旗标；未知旗标不把模型输入当契约。公开键目录来自官方源码
Flag/FlagSpec.Name AST字面量，另补Cobra通用help及实际1.0.69离线帮助确认的公共/
Drive typed flags；old_owner_perm/remove_old_owner/stay_put属该补充来源。

操作类别来自宿主解析的当前CLI帮助契约和请求参数，或已有私有HTTP控制帧；不采信
模型自报类别。标签只描述请求类别，不证明接口受支持、HTTP已发送、权限可用或业务
成功；未知契约保持unknown。raw API标签不构成API schema校验。scope与参数字段均在
emit/persist两次投影时重新校验，原始响应/URL/命令/值不入账本。无额外运行时CLI/
模型/API调用；数据处理和工具选择方式保持。

新增组件覆盖真实broker/executor的scope白名单、未知名称计数、结构化来源、当前参数
契约交集、错误subtype配对、不可信契约、动态字段/值泄漏及原ACK/unknown保持。
定向诊断变异增至8项；旧日志字段缺失仍是缺失。管理员历史日志证据与此修复分开。
