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

单次注入上限 30 万字符，超过直接报错而不是静默截断。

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

## 测试

```sh
node --test tests/plugin.test.mjs
```

12 项，全部离线：配置合并、工具注册、schema、文件块拼装、路径校验、端口不通时的状态报告。
