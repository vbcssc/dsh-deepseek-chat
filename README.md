# dsh-deepseek-chat

把 DeepSeek 网页版（chat.deepseek.com）接进 DeepSeek Harness。模型调用 `deepseek_chat` 提问，拿回纯文本回答——走网页版账号，不消耗 API 额度。

## 和 API 的区别

| | 本插件 | DeepSeek API |
|---|---|---|
| 计费 | 网页版账号的会话额度 | 按 token 计费 |
| 模型 | 网页版当前提供的模型 | 自主选型 |
| 多轮 | 每次调用开新对话 | 自己维护 messages |
| 用途 | 让免费的网页版读整份代码做分析 | 生产调用 |

## 关键设计：文件内容注入

`files` 参数不是上传附件，而是**把文件读成文本拼进消息**。

好处有两个：模型一定能看到全文（不依赖附件解析），而且文件内容由插件子进程读取——**主模型的上下文一点都不涨**。你只传路径，prompt 里写要它做什么。

单次注入上限 9 万字符，超过在本地直接报错而不是静默截断。

## 容量上限（实测）

注入和上传是两条不同的路径，上限也不一样。下面全部是 2026-12-14 实测：往文本里埋唯一标记，问模型标记是什么——能答出来才算真的读到了。

### 注入（本插件的 `files` 走的这条路）

| 内容类型 | 结果 |
|---|---|
| 真实插件源码，10 万字符 | 通过，模型读到末尾标记 |
| 真实插件源码，10.5 万字符 | 被拒，页面提示「内容超长，请删减后再试」 |
| 纯重复 `A`，20 万字符 | 通过 |
| 纯重复 `A`，40 万字符 | 被拒 |

所以限制**不是固定字符数**：BPE 会把重复串压成极少的 token，同样的字符数，重复内容能装更多。按真实代码算，**10 万字符是天花板**。

超限时 DeepSeek **不是部分接收，而是整条退回**。插件因此把上限设在 9 万——留一成余量，出错在本地而不是等服务端。

注入 8.8 万字符（88 KB 文件）实测 27.4 秒，模型准确读到最后一行。

### 上传附件（`input[type=file]`，本插件没走这条路）

上传一个文件，每 10% 埋一个标记，看模型能报出到第几个：

| 文件大小 | 读到的标记 | 折算有效字符 |
|---|---|---|
| 4 万 | 9/9 全部 | 完整 |
| 5 万 | 9/9 | 完整 |
| 5.5 万 | 9/9 | 完整 |
| 5.8 万 | 8/9（到 80%） | ≈4.6 万 |
| 6 万 | 8/9（到 80%） | ≈4.8 万 |
| 8 万 | 6/9（到 60%） | ≈4.8 万 |
| 15 万 | 3/9（到 30%） | ≈4.5 万 |

**上传路径会在约 5 万字符处静默截断**：不报错、不提示，模型只是看不到后面的内容。这是它比注入更危险的地方——你无法从回复里判断文件读全了没有。

好消息是上传文件读的是**全文而不是摘要**。19 KB 的文档里同时埋了中间标记和末尾标记，模型两个都答对了。

## 需要登录一次

DeepSeek 网页版没有游客模式，未登录会跳到 `/sign_in`。

首次使用：桌面快捷方式「DeepSeek Chat」双击打开，登录一次。登录态存在专用配置目录
（`%LOCALAPPDATA%\dsh\chrome-profile-deepseek`），之后长期复用。

插件和快捷方式共用这个目录，所以你手动登录的那个窗口，插件能直接接管。

没登录时插件会明确报错：

> DeepSeek 需要登录。请在这个窗口里登录一次……

## 安装

```sh
dsh plugin --profile desktop add "link:D:\docker_and_big_models\开源仓库-分析区\dsh-deepseek-chat"
```

然后在 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 里加上 `"dsh-deepseek-chat"`，重启 DSH。

## 桌面快捷方式

```sh
chrome.exe --app=https://chat.deepseek.com/ \
  --user-data-dir="C:\Users\<user>\AppData\Local\dsh\chrome-profile-deepseek" \
  --no-first-run --no-default-browser-check --remote-debugging-port=9337
```

`--app=` 起成无地址栏的独立窗口。

## 上下文用量（usage）

网页版没有「压缩上下文」命令，页面上也不直接显示用了多少。但 DeepSeek 自己的 `/api/v0/chat/completion` 流式响应里带着真实统计（`accumulated_token_usage` 和 `usage_breakdown`）。这些数字不在 DOM 里，所以插件在页面里 hook 了 `XMLHttpRequest`，把最近一次 completion 的数值抄到 `window.__dshUsageHook`，随 `deepseek_chat` 的返回值一起给出：

```json
"usage": {
  "percent": 0.006595734627016129,
  "progress": 0.00006595734627016129,
  "text": "截至本轮，对话长度已用 0%",
  "input_tokens": 66,
  "output_tokens": 16,
  "total_tokens": 82,
  "accumulated_token_usage": 67,
  "cost": "0.00026 元"
}
```

响应里的原文（实测）：

```json
"usage_breakdown": {
  "footer": { "text": "截至本轮，对话长度已用 0%", "progress": 6.595734627016129e-05 },
  "sections": [{ "items": [
    { "title": "输入", "subtitle": "缓存未命中", "quantity": "66 tokens" },
    { "title": "输出", "quantity": "23 tokens" }
  ]}]
}
```

- `percent` = `progress × 100`，是 DeepSeek 自己算的「对话长度已用」百分比；分母是模型的上下文窗口（66 tokens 对应 progress ≈ 6.6e-5，约 100 万 tokens）。
- `input_tokens` 是本轮输入 tokens，包含之前的历史，**约等于发言当时的上下文长度**；`output_tokens` 是这一轮回答的消耗。
- 只反映最近一次回答时的状态。新对话、刷新页面之后还没提问时读不到，返回值里就没有 `usage` 字段（不会拿上一次的旧值冒充）。
- 每次发送前会先清掉上一轮的记录（`resetUsage()`），等本轮响应进来才有新值。
- 工具渲染的首行会带上「上下文已用 x.xx%」。要判断该不该新开对话，看 `usage.percent`——接近模型的窗口上限就该换会话或拆小文件。

## 工具

### `deepseek_chat`

| 参数 | 类型 | 说明 |
|---|---|---|
| `prompt` | string | 要问的内容（必填） |
| `files` | string[] | 文件绝对路径；内容读成文本注入，模型能看到全文 |
| `timeout_ms` | number | 等待上限，默认 180000 |

### `deepseek_status`

报告 CDP 端口是否在监听、页面是否就绪、是否停在登录页。

## 配置

`cordis.patch.yml` 里可改：

| 键 | 默认 | 说明 |
|---|---|---|
| `cdpPort` | `9337` | 调试端口 |
| `chromeExe` | Chrome 安装路径 | 主程序位置 |
| `profileDir` | `''` | 空串 = `%LOCALAPPDATA%\dsh\chrome-profile-deepseek` |
| `homeUrl` | `https://chat.deepseek.com/` | 每次提问都导航到这里，等于开新对话 |
| `timeoutMs` | `180000` | 单次等待上限 |
| `autoLaunch` | `true` | 端口不通时自动拉起 Chrome |
| `appMode` | `true` | 用 `--app=` 起独立窗口 |
| `autoThinking` | `true` | 发送前点亮「深度思考」 |
| `autoSearch` | `false` | 发送前点亮「联网搜索」。读本地代码用不上，开着还慢 |

## 端口分配

| 站点 | 端口 |
|---|---|
| 千问网页版 | 9333 |
| MiniMax | 9335 |
| Qwen4-Max 平台 | 9336 |
| **DeepSeek** | **9337** |

## 踩过的坑

**页面被判成 hidden 时，读不到任何消息。** 这是最花时间的一个。窗口被遮挡时
Chrome 把页面标成 `document.visibilityState === "hidden"`，DeepSeek 的虚拟列表
在这种情况下**什么都不渲染**——发送照常成功（网络请求发了、URL 变成会话页），
但 DOM 里 `.ds-message` 数量是 0，读回答只能拿到空串，表现为「等了 180 秒没有回答」。

修法两条：`connect()` 里调 `Page.bringToFront` + `Emulation.setFocusEmulationEnabled`，
启动参数再加 `--disable-features=CalculateNativeWinOcclusion`。

**发送按钮不是最先找到的那个。** 输入框右边有两个 34×34 的按钮：
`ds-button--iconLabelPrimary`（不是发送，点它没反应）和
`ds-button--filled`（圆形主按钮，真正的发送）。用后者。

**Enter 发不出去。** `rawKeyDown + text` 和 `keyDown` 两种都试过，输入框里留着字
就是不发。最终走 `el.click()`。

**输入长文本后按钮会跑。** textarea 被撑高，按钮跟着往下移（实测从输入框中心
跑到下方 197px），所以不能用「同一水平线」定位，得按「输入框右边缘 + 下方 200px 内」。

**不能用 `el.value = ...` 赋值。** 页面看着有字，但 React 内部 state 没更新，
随后点发送会发出空消息。必须用 CDP 的 `Input.insertText`。

**上下文用量不在 DOM 里，靠 hook XHR。** DeepSeek 不会把 token 数画到界面上，只有 `/api/v0/chat/completion` 的 SSE 响应里有：`accumulated_token_usage` 和 `usage_breakdown`（footer.progress 是已用比例，sections 里有输入/输出 tokens）。探针用 `Page.addScriptToEvaluateOnNewDocument` 安装，新对话的导航之后依然生效；每个文档幂等。读不到（页面刚刷新、还没提问）时 `usage` 字段整个不出现，不拿旧值冒充。

## 选择器

| 目标 | 选择器 | 备注 |
|---|---|---|
| 输入框 | `textarea[placeholder*="发送消息"]` | 没有 id，class 是哈希 |
| 发送按钮 | `div[role="button"].ds-button--filled` | 圆形主按钮 |
| 回答正文 | `.ds-assistant-message-main-content` | 思考内容在 `.ds-think-content` 里，不在此容器内 |
| 开关 | `.ds-toggle-button` | 状态在 `aria-pressed` 上，`el.click()` 可翻 |

## 测试

```sh
node --test tests/plugin.test.mjs
```

18 项，全部离线：配置合并、工具注册、schema、文件块拼装、路径校验、端口不通时的状态报告。
