# 双模型独立开发基线

当前真实业务已验收的版本与呈现约定见 [2026-12-01 验收基线](accepted-dual-model-baseline-20261201.md)。下文保留初建和迁移时点的记录。

本分支用于后续双模型源码修改与验证，采用独立 Git 仓库；不再把缓存目录里的开发分支或安装副本当源码。

## 本次合并依据

- 分支：`integration/dual-model-baseline-20261129`。
- 已知主线：`33eaf58b0ec7dd7c5547fcc3a8a68fa93f8478e5`。
- 双模型已有提交末端：`ce879bac2eccac67e10740adb8a2ae36274cb044`。
- 对当时 60 个已修改/新增源码文件的完整快照：`4d9fd456f89a78c3961d9dc8f5eabd1f84987735`。
- 合并提交：`8bf8dcf`。同时包含上述主线及快照祖先。
- 初建时 GitHub fetch 曾超时。2026-11-30 10:00（Asia/Shanghai）重试成功：`git -c http.version=HTTP/1.1 fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main` 返回 0。远端 main 仍为 `33eaf58b0ec7dd7c5547fcc3a8a68fa93f8478e5`；`git merge-base --is-ancestor origin/main HEAD` 返回 0，`git rev-list --left-right --count HEAD...origin/main` 为 `7 0`，确认当前集成提交包含此时远端 main，无需再次合并。这是本次核验时点的结论，后续同步仍需重新 fetch。

冲突处理保留当前原生通用执行链路、单/双模型配置切换、安全边界与现有组件验证；没有恢复旧的固定产物协议。合并后的所有 src 文件与源码快照逐文件一致，主线补充的模式说明保留在 README 中。

## 后续工作方式

1. 以本分支作为集成基线，具体改动另建 `feature/*` 或 `fix/*` 分支；通过验证后合回本基线。
2. 构建和组件检查仅从本仓库运行；不要在旧缓存源码目录或安装目录改代码。
3. 每次现场加载记录源码提交、构建哈希、安装路径、实际会话路由及恢复收据。同一轮验收只能对应这份确定产物。
4. 单/双模型仍由宿主配置控制，不因换源码分支自动改安装环境。现行代码默认 single，显式配置 dual 才启用双模型；不得据此自动切换任何现有会话。
5. `data-mcp-dual-test` 是现有受限安装的插件标识，与 Git 分支名称是两件事。本次未更名插件、未扩大启用范围，也未切换用户会话。
6. 真实业务验收按真人请求执行；构建和假资源组件回归不等于业务通过。未知外部写入不得重放。

仓库不包含授权库、用户凭据、私有描述符、结果数据、临时日志或旧安装副本。node_modules 与 dist 均忽略。开发依赖为独立本地副本，不指向旧工作区；本次没有联网重装或改依赖版本。

## 配套宿主边界

Data MCP 的独立基线不等于独立宿主部署。现行通道依赖宿主提供可信身份、私有工具授权、受控结果投递、受保护资源登记、单会话生命周期等能力。

图片逻辑名修复需要同时具备私有交接适配与宿主逻辑文件名解析。宿主源码补丁单独保存在 `docs/patches/botmux-logical-filenames.patch`，供其所属仓库审查；不要把它直接当已合入公共宿主主线或已发布版本。

本次已加载的宿主安装 build ID：`beb299e60a4e64ef1ea7527818f08d3a18fb8bf7f38e1b7726be2dfdf989a788`。
现有受限插件还含安装侧精确 plugin/session 守卫；通用源码构建不包含某个用户会话的固定标识，不可直接以无守卫构建覆盖受限安装。

## 验证与限制

- 本独立仓库的插件 `bun run build`、`node scripts/validate.mjs` 通过。
- 经宿主围栏执行 `scripts/test-host-result-delivery.mjs`、`scripts/test-external-tool-policy.mjs` 通过。
- `scripts/test-host-image-handoff.mjs <host-checkout>` 对已安装宿主通过：真实快照/交接/存储/图文组装，假资源、假上传/发送，无真实模型或网络调用。
- 未执行合成模型/业务测试或性能试验，未执行新的业务 SQL、Base 写入或旧结果补发。
- 尚未推送分支或建立 PR。已在上述时点确认 GitHub 远端 main；本次拉取未改变源码实现、现场安装或会话绑定。

## 2026-11-30 源码增量

后续外部操作修改在 `fix/external-operation-grants-20261130`，仍以本独立仓库为起点。机器人创建/写入后转交的最新实现和验证见 `external-operation-grants-20261130.md`；这是源码候选，未覆盖现有安装、未扩大受限插件启用范围。
