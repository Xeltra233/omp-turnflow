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

在 omp 终端输入 `/turnflow`，先手动选择要配置的供应商（不会自动跟随当前或回退模型），再选择本会话策略，或「保存为 <供应商> 的跨项目默认」。保存后，同一 OMP 用户配置下重启、切换项目或新建会话都按供应商 ID 自动匹配。**同一供应商的不同模型共用策略**，区分大小写，不按模型名称、域名或网关最终路由匹配。未配置的供应商只保留错误兜底。手动选择的供应商只决定配置写入哪一项；请求时仍按当前实际模型所属供应商应用对应策略，不会把原供应商策略套到回退后的模型。

例如，以下两条命令可直接设置两个供应商，无需先切换模型：

```text
/turnflow global pirten 85 40
/turnflow global xingchi on
```

`global` 后省略供应商 ID 时使用当前供应商。`/turnflow global off` 移除当前供应商的全局默认，`/turnflow list` 查看已保存的策略。

**生效优先级**：本会话临时设置（包括 `off`） > 本次启动的 `--turnflow` > 该供应商的全局默认 > 仅错误兜底。保存全局默认不撤销已有临时设置。以下命令只操作当前供应商，不写入全局配置：

| 命令 | 效果 |
| --- | --- |
| `/turnflow on` | 锚点折叠：超过 85 轮时折叠早期历史，保留最近至少 30 轮 |
| `/turnflow light` | 轻量交接：同样以 85 轮为上限，保留最近至少 12 轮 |
| `/turnflow 60 20` | 自定义上限和保留轮数，两个正整数，前者大于后者 |
| `/turnflow status` | 查看生效来源、策略和最近上下文的估算轮数，不是上游实际计数 |
| `/turnflow off` | 仅本会话关闭主动折叠，仍保留精确错误保护 |
| `/turnflow reset` | 清除本会话覆盖，重新继承启动参数或全局默认 |

启动时可传 `omp --turnflow magpie` 或 `omp --turnflow magpie:85:30`，将 `magpie` 换成 `/turnflow status` 显示的供应商 ID。切换会话时清除临时覆盖，启动参数仍有效。

全局默认独立保存在 OMP 当前档案的 `turnflow.json`（通常为 `~/.omp/agent/turnflow.json`，目录由 [OMP](https://github.com/can1357/oh-my-pi/blob/v19.7.0/packages/utils/src/dirs.ts) 决定）。只保存供应商 ID 和轮数，不写项目文件。当前进程保存后立即更新，其他已打开的进程在新建或切换会话时重新读取。文件损坏时会提示并跳过全局默认，不会覆盖原文件。并发写入冲突时请稍后重新保存。

### 折叠方式

借鉴[百轮守护](https://github.com/q80480305/xingchi-turn-guard)的分段策略，在 omp 的 `context` 请求副本上按连续模型回复块估算轮数，工具结果会分隔回复块。错误和中止不计入。以 85 / 30 为例，86 轮时折叠前 55 轮；直到 139 轮都复用相同的折叠边界，140 轮时折叠前 110 轮。摘录自身预留一轮。

- 用户消息（包括中途纠偏）、系统和开发者指令、已有压缩记录、近期完整交互原样保留。较早的模型回复替换为一条助手历史摘录，最多含最近 10 段可见文字（每段截取前 280 字符）和 16 个工具名称及成败状态。不是完整语义摘要，不保留早期思考块、工具参数和输出正文。
- 无法安全分开工具调用与结果时，提示并原样发送。折叠不切换模型、不轮换缓存键、不新建会话。仅适合按请求历史计轮的服务，不处理 token 上限或服务端独立计数；若已有网关在折叠同一批历史，建议只开一处。

## 错误兜底的精确边界

- 仅检查实时 `message_end` 中当前 assistant 错误消息的 `errorMessage`，匹配精确的 `param=session_turn_limit_exceeded` 或 JSON `"param":"session_turn_limit_exceeded"`。
- 不匹配用户粘贴的日志、普通回复和旧历史；不根据 HTTP 400、105 轮、中文提示或英文提示猜测。
- `ECONNRESET`、`INSUFFICIENT_BALANCE`、`model_not_found`、其他 400 和上下文长度错误均不触发本插件。
- 每个失败消息最多尝试一次，压缩期间不重入，失败显示错误但不循环重试。
- 识别到目标错误时立即调用宿主前台压缩入口，由宿主取消旧回合的自动重试并阻塞后续请求，直到压缩完成；不再通过后台定时器延后启动。
- 沿用 omp 当前的压缩策略，不修改模型或配置，不新开会话。压缩成功后交给 omp 安排一次内置 continuation（受 omp 的 `compaction.autoContinue` 控制，默认开启；关闭时不自动续接，用户仍可按 F5 重试），继续使用压缩后的当前会话；不会重复发送原请求，也不会因其他错误进入重试循环。若压缩后的下一回合再次遇到同一上限，插件只提示并停止，不会连续压缩；之后用户主动发起的新请求仍可重新触发。压缩失败则只报告错误，不自动重试。

是否开启请求折叠都不改变以上兜底。只有精确命中时才调用宿主压缩并可能写入本地压缩记录，其他错误仍由宿主处理。上游是否重置轮数取决于它对当前压缩方式的支持，压缩也可能因上游故障失败。

## 验证

```powershell
npm test
```

需要 Node.js 22+，且 `omp` 在 PATH 中（可通过 `OMP_TEST_BIN` 指定可执行文件）。测试覆盖精确匹配与并发边界，并启动隔离的真实 omp RPC 进程，使用确定性测试提供者验证压缩写入和后续上下文。测试不访问真实模型，不读取用户账户或会话；测试提供者不等于真实上游验收。

集成回归对照提供者收到的历史和 omp 本地分支，并开启自动重试、延迟摘要返回，检查目标失败请求不会在压缩期间重发、压缩完成后由宿主自动继续一次、普通网络错误仍按原设置重试。

实现依据：[omp 扩展接口](https://github.com/can1357/oh-my-pi/blob/v19.7.0/packages/coding-agent/src/extensibility/extensions/types.ts)、[请求上下文事件](https://github.com/can1357/oh-my-pi/blob/v19.7.0/packages/coding-agent/src/extensibility/shared-events.ts)。
