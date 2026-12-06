# omp-turnflow

只在模型返回 `param=session_turn_limit_exceeded` 时调用 omp 自带的上下文压缩。无运行时依赖。

## 加载

在需要使用插件的项目目录中启动：

```powershell
omp -e "C:/path/to/omp-turnflow"
```

路径指向本插件目录；移动目录后相应修改路径。无需 `npm install`。也可以把 `index.js` 单独复制为目标项目的 `.omp/extensions/turnflow.js`，由新启动的 omp 自动加载。只选一种加载方式，避免把多个副本同时加载。

本项目没有修改全局配置或安装到全局扩展目录。停用时去掉 `-e` 参数，或移除自己复制的扩展文件，重新启动 omp。

## 精确边界

- 仅检查当前结束回合的最后一条 assistant 错误消息的 `errorMessage`，匹配精确的 `param=session_turn_limit_exceeded` 或 JSON `"param":"session_turn_limit_exceeded"`。
- 不匹配用户粘贴的日志、普通回复和旧历史；不根据 HTTP 400、105 轮、中文提示或英文提示猜测。
- `ECONNRESET`、`INSUFFICIENT_BALANCE`、`model_not_found`、其他 400 和上下文长度错误均不触发本插件。
- 每个失败会话叶节点最多尝试一次，压缩期间不重入，失败显示错误但不循环重试。
- 延后到事件回调结束再压缩；若期间切换会话、历史发生变化、开始新请求或已有待处理输入，放弃这次触发，避免中断用户的新操作。
- 沿用 omp 当前的压缩策略，不修改模型或配置，不新开会话，不自动发送“继续”。压缩完成后可自行继续。

这些限制只约束本插件；不禁用 omp 原有的重试或自动维护机制。上游是否重置会话轮数取决于它对当前压缩方式的支持，压缩也可能因上游故障失败。

## 验证

```powershell
npm test
```

需要 Node.js 22+，且 `omp` 在 PATH 中（可通过 `OMP_TEST_BIN` 指定可执行文件）。测试覆盖严格匹配与并发边界，并启动隔离的真实 omp RPC 进程，使用确定性测试提供者验证压缩写入和后续上下文。测试不访问真实模型，不读取用户账户或会话；测试提供者不等于真实上游验收。

已在 omp 19.2.1、Node.js 26.13.1 上运行 `npm test`：31 项通过，包括真实 omp RPC 集成测试。

实现依据：[omp 扩展接口](https://github.com/can1357/oh-my-pi/blob/v19.2.1/packages/coding-agent/docs/extensions.md)、[压缩生命周期](https://github.com/can1357/oh-my-pi/blob/v19.2.1/packages/coding-agent/src/session/session-maintenance.ts)。
