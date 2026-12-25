# omp-turnflow

默认只在模型返回 `param=session_turn_limit_exceeded` 时调用 omp 自带的上下文压缩，防止等待摘要时重试旧请求。对有回复轮数上限的供应商，还可以开启**请求前折叠**：只缩短发给模型的历史，不改本地记录，不单独请求摘要模型。无运行时依赖。

## 安装（推荐）

先安装 omp 和 Git，确保 `omp`、`git` 都在 PATH 中。安装插件不需要另装 Bun，也不需要运行 `npm install`。开发和验证使用 omp 19.7.0。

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

## 选用请求前折叠

在 omp 终端输入 `/turnflow` 打开选择菜单。标题显示当前 omp 供应商、策略，以及开启后最近一次准备上下文时折叠前后的估算轮数。它不是上游的实际计数。切换只影响当前会话中的这个供应商，不写配置。也可以直接输入命令：

| 命令 | 效果 |
| --- | --- |
| `/turnflow on` | 锚点折叠：超过 85 轮时折叠早期历史，保留最近至少 30 轮 |
| `/turnflow light` | 轻量交接：同样以 85 轮为上限，保留最近至少 12 轮 |
| `/turnflow 60 20` | 自定义上限和保留轮数，两个正整数，前者大于后者 |
| `/turnflow status` | 查看当前策略和最近上下文，不打开菜单 |
| `/turnflow off` | 关闭主动折叠，仍保留精确错误保护 |

需要在启动时开启（包括非交互运行），可传 `omp --turnflow magpie` 或 `omp --turnflow magpie:85:30`。将 `magpie` 换成 `/turnflow status` 显示的供应商 ID，精确匹配。切换会话后恢复启动选项。若 omp 后面还有网关，插件只知道 omp 选中的供应商，无法识别网关最终路由。

借鉴[百轮守护](https://github.com/q80480305/xingchi-turn-guard)的分段策略，在 omp 的 `context` 请求副本上按连续模型回复块估算轮数，工具结果会分隔回复块。错误和中止不计入。以 85 / 30 为例，86 轮时折叠前 55 轮；直到 139 轮都复用相同的折叠边界，140 轮时折叠前 110 轮。摘录自身预留一轮。

- 用户消息（包括中途纠偏）、系统和开发者指令、已有压缩记录、近期完整交互原样保留。较早的模型回复替换为一条助手历史摘录，最多含最近 10 段可见文字（每段截取前 280 字符）和 16 个工具名称及成败状态。不是完整语义摘要，不保留早期思考块、工具参数和输出正文。
- 无法安全分开工具调用与结果时，提示并原样发送。折叠不切换模型、不轮换缓存键、不新建会话。仅适合按请求历史计轮的服务，不处理 token 上限或服务端独立计数；若已有网关在折叠同一批历史，建议只开一处。

## 错误兜底的精确边界

- 仅检查实时 `message_end` 中当前 assistant 错误消息的 `errorMessage`，匹配精确的 `param=session_turn_limit_exceeded` 或 JSON `"param":"session_turn_limit_exceeded"`。
- 不匹配用户粘贴的日志、普通回复和旧历史；不根据 HTTP 400、105 轮、中文提示或英文提示猜测。
- `ECONNRESET`、`INSUFFICIENT_BALANCE`、`model_not_found`、其他 400 和上下文长度错误均不触发本插件。
- 每个失败消息最多尝试一次，压缩期间不重入，失败显示错误但不循环重试。
- 识别到目标错误时立即调用宿主前台压缩入口，由宿主取消旧回合的自动重试并阻塞后续请求，直到压缩完成；不再通过后台定时器延后启动。
- 沿用 omp 当前的压缩策略，不修改模型或配置，不新开会话，不自动发送“继续”。压缩完成后可自行继续。

是否开启请求折叠都不改变以上兜底。只有精确命中时才调用宿主压缩并可能写入本地压缩记录，其他错误仍由宿主处理。上游是否重置轮数取决于它对当前压缩方式的支持，压缩也可能因上游故障失败。

## 验证

```powershell
npm test
```

需要 Node.js 22+，且 `omp` 在 PATH 中（可通过 `OMP_TEST_BIN` 指定可执行文件）。测试覆盖精确匹配与并发边界，并启动隔离的真实 omp RPC 进程，使用确定性测试提供者验证压缩写入和后续上下文。测试不访问真实模型，不读取用户账户或会话；测试提供者不等于真实上游验收。

集成回归对照提供者收到的历史和 omp 本地分支，并开启自动重试、延迟摘要返回，检查目标失败请求不会在压缩期间重发、普通网络错误仍按原设置重试。

实现依据：[omp 扩展接口](https://github.com/can1357/oh-my-pi/blob/v19.7.0/packages/coding-agent/src/extensibility/extensions/types.ts)、[请求上下文事件](https://github.com/can1357/oh-my-pi/blob/v19.7.0/packages/coding-agent/src/extensibility/shared-events.ts)。
