# 私有宿主库的 Node 加载回归

私有工具 helper 由 MCP 进程的 `process.execPath` 启动。宿主库将含 CommonJS
依赖的代码打成 ESM，必须保留 `createRequire`、`__filename` 和 `__dirname`
兼容引导。仅用 Bun 加载不能证明 Node 可用。

在仓库指定围栏下依次执行（宿主源码必须是可维护的 botmux 仓库顶层）：

```sh
node scripts/build-user-library.mjs <botmux-source-root>
node scripts/test-user-library-node.mjs
```

回归读取本次构建收据及其真实库字节，校验哈希；用 Node 执行真实加载函数及
helper IPC。空的临时机器人配置应在库成功导入后报策略拒绝，不调用身份服务、
凭据或飞书接口。删除构建产物的兼容引导后，导入和 IPC 必须失败。

库导入失败统一返回 `protected_tool_host_library_unavailable`，不输出原始堆栈，
不将构建/加载故障误报为需要个人授权。构建与安装分离；激活时同步更新私有
配置和目标会话快照中的内容哈希引用，保留旧库、配置与 helper 回退副本。
