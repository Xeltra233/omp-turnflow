# omp-turnflow

只在模型返回 `param=session_turn_limit_exceeded` 时调用 omp 自带的上下文压缩。无运行时依赖。

## 安装（推荐）

先安装 omp 和 Git，确保 `omp`、`git` 都在 PATH 中。已验证 omp 19.2.1；安装插件不需要另装 Bun，也不需要运行 `npm install`。

从 GitHub 安装到当前用户的 omp 插件目录：

```powershell
omp plugin install github:Xeltra233/omp-turnflow
```

检查安装结果：

```powershell
omp plugin list
```

确认列表中有已启用的 `omp-turnflow`，然后关闭并重新启动 omp。此后在任意项目直接运行 `omp` 即可自动加载，不需要每次传入 `-e`。

### 卸载

```powershell
omp plugin uninstall omp-turnflow
```

卸载后重新启动 omp。

## 临时加载（不安装）

如果只想试用或调试，先下载源码：

```powershell
git clone https://github.com/Xeltra233/omp-turnflow.git
```

在需要使用插件的项目目录中，指定下载后的插件目录：

```powershell
omp -e "C:/path/to/omp-turnflow"
```

把路径替换为实际的绝对路径。停用时去掉 `-e` 参数，重新启动 omp。

也可以只为一个项目安装：将仓库中的 `index.js` 复制为该项目的 `.omp/extensions/turnflow.js`（目录不存在则先创建），重新启动 omp。卸载时删除这份文件并重启。全局安装、项目复制和临时加载只选一种，避免重复加载多个副本。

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
