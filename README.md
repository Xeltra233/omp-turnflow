# omp-turnflow

只在模型返回 `param=session_turn_limit_exceeded` 时调用 omp 自带的上下文压缩；识别到错误后立即占住压缩入口，避免等待摘要时重试旧请求。无运行时依赖。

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

已安装旧版时更新，再重新启动 omp：

```powershell
omp plugin upgrade omp-turnflow
```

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

- 仅检查实时 `message_end` 中当前 assistant 错误消息的 `errorMessage`，匹配精确的 `param=session_turn_limit_exceeded` 或 JSON `"param":"session_turn_limit_exceeded"`。
- 不匹配用户粘贴的日志、普通回复和旧历史；不根据 HTTP 400、105 轮、中文提示或英文提示猜测。
- `ECONNRESET`、`INSUFFICIENT_BALANCE`、`model_not_found`、其他 400 和上下文长度错误均不触发本插件。
- 每个失败消息最多尝试一次，压缩期间不重入，失败显示错误但不循环重试。
- 识别到目标错误时立即调用宿主前台压缩入口，由宿主取消旧回合的自动重试并阻塞后续请求，直到压缩完成；不再通过后台定时器延后启动。
- 沿用 omp 当前的压缩策略，不修改模型或配置，不新开会话，不自动发送“继续”。压缩完成后可自行继续。

这些限制只约束本插件；除目标错误的旧回合重试由压缩取消外，不改变其他错误的重试或自动维护设置。上游是否重置会话轮数取决于它对当前压缩方式的支持，压缩也可能因上游故障失败。

## 验证

```powershell
npm test
```

需要 Node.js 22+，且 `omp` 在 PATH 中（可通过 `OMP_TEST_BIN` 指定可执行文件）。测试覆盖精确匹配与并发边界，并启动隔离的真实 omp RPC 进程，使用确定性测试提供者验证压缩写入和后续上下文。测试不访问真实模型，不读取用户账户或会话；测试提供者不等于真实上游验收。

在 omp 19.2.1 上运行 `npm test`：32 项通过，0 失败。集成回归开启自动重试并延迟摘要返回，确认目标失败请求不会在压缩期间重发，普通网络错误仍按原设置重试。

实现依据：[omp 扩展接口](https://github.com/can1357/oh-my-pi/blob/v19.2.1/packages/coding-agent/docs/extensions.md)、[压缩生命周期](https://github.com/can1357/oh-my-pi/blob/v19.2.1/packages/coding-agent/src/session/session-maintenance.ts)。
