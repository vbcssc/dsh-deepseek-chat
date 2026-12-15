/**
 * dsh-deepseek-chat —— 让 DSH 里的 agent 用上 DeepSeek 网页版（chat.deepseek.com）。
 *
 * 和 API 的区别：走网页版不消耗 API 额度，用的是账号在网页端的会话。适合把整份
 * 代码文件丢过去做分析——文件内容由插件子进程读出来注入消息，主模型的上下文
 * 一点不涨。
 *
 * 需要登录一次：这个站没有游客模式。登录态存在专用 Chrome 配置目录里。
 *
 * @module dsh-deepseek-chat
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveRuntime } from './resolve-node.mjs'

export const name = 'dsh-deepseek-chat'

/** 需要 DSH 的工具注册表。 */
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHAT_MJS = path.join(HERE, '..', 'tools', 'chat.mjs')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9337,
  chromeExe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  profileDir: '',
  homeUrl: 'https://chat.deepseek.com/',
  timeoutMs: 180000,
  autoLaunch: true,
  appMode: true,
  autoThinking: true,
  autoSearch: false,
}

/** 合并配置。 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  const str = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d)
  const bool = (v, d) => (v === undefined ? d : Boolean(v))
  return {
    enabled: bool(c.enabled, DEFAULTS.enabled),
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    chromeExe: str(c.chromeExe, DEFAULTS.chromeExe),
    profileDir: typeof c.profileDir === 'string' ? c.profileDir.trim() : DEFAULTS.profileDir,
    homeUrl: str(c.homeUrl, DEFAULTS.homeUrl),
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    autoLaunch: bool(c.autoLaunch, DEFAULTS.autoLaunch),
    appMode: bool(c.appMode, DEFAULTS.appMode),
    autoThinking: bool(c.autoThinking, DEFAULTS.autoThinking),
    autoSearch: bool(c.autoSearch, DEFAULTS.autoSearch),
  }
}

/**
 * 跑一次 tools/chat.mjs，返回它打印的 JSON。
 * @param {{file: string, env: object}} runtime
 * @param {object} payload 传给脚本的 JSON（从 stdin 进）
 * @param {{signal?: AbortSignal, timeoutMs: number}} opts
 */
function runScript(runtime, payload, opts) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      child = spawn(runtime.file, [CHAT_MJS, '--stdin-json', '--json'], {
        env: runtime.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      finish({ ok: false, error: '启动 node 子进程失败: ' + (e?.message || e) })
      return
    }

    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: `子进程超时（>${Math.round((opts.timeoutMs + 30000) / 1000)}s）` })
    }, opts.timeoutMs + 30000)

    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: '调用被取消' })
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: 'node 子进程错误: ' + (e?.message || e) }) })
    child.on('close', () => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const stderr = Buffer.concat(err).toString('utf8').trim()
      const jsonText = stdout.startsWith('{') ? stdout : (stdout.slice(stdout.indexOf('{')) || '')
      try {
        finish(JSON.parse(jsonText))
      } catch {
        finish({ ok: false, error: (stderr || stdout || '执行失败（无输出）').slice(0, 1200) })
      }
    })

    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch (e) {
      clearTimeout(timer)
      finish({ ok: false, error: '写入子进程失败: ' + (e?.message || e) })
    }
  })
}

/** 生成 deepseek_chat 的描述。 */
/**
 * 把 bridge 读到的用量转成工具输出的 snake_case 字段。
 * 只带上确实拿到的数字（null / undefined 一律不写，免得 schema 校验失败）。
 */
export function mapUsage(u) {
  if (!u || typeof u !== 'object') return undefined
  const num = (v) => (v === null || v === undefined || v === '' ? undefined : (Number.isFinite(Number(v)) ? Number(v) : undefined))
  const out = {}
  const percent = num(u.percent)
  if (percent !== undefined) out.percent = percent
  const progress = num(u.progress)
  if (progress !== undefined) out.progress = progress
  if (u.text) out.text = String(u.text)
  const input = num(u.inputTokens)
  if (input !== undefined) out.input_tokens = input
  const output = num(u.outputTokens)
  if (output !== undefined) out.output_tokens = output
  const total = num(u.totalTokens)
  if (total !== undefined) out.total_tokens = total
  const acc = num(u.accumulatedTokenUsage)
  if (acc !== undefined) out.accumulated_token_usage = acc
  if (u.cost) out.cost = String(u.cost)
  return Object.keys(out).length ? out : undefined
}

function buildChatDescription() {
  return [
    '把问题发给 DeepSeek 网页版（chat.deepseek.com），拿回它生成的纯文本回答。',
    '走的是网页版账号，不消耗 API 额度。适合让 DeepSeek 读整份代码文件做分析、当第二意见。',
    '',
    '传文件：用 `files` 传绝对路径，插件把文件内容读成文本拼进消息，模型能看到全文。',
    '文件由插件子进程读取，不占你的上下文——`prompt` 里只写要它做什么。',
    '注意走的是消息注入而不是附件上传：好处是上下限更高（约 10 万字符，上传只有约 5 万）',
    '且超限会明确报错，不会像上传那样静默截断。',
    '',
    '需要登录：首次使用前要在那个专用 Chrome 窗口里登录一次 DeepSeek 账号，',
    '之后长期复用。没登录时会明确报错，不会静默失败。',
    '',
    '上下文用量：每次回答的返回值里带 usage，是本轮 completion 响应里的真实统计——',
    'usage.percent 是 DeepSeek 自己算的「对话长度已用」百分比（分母是上下文窗口），',
    'usage.input_tokens 是本轮输入 tokens（约等于当时的上下文长度），output_tokens 是回答消耗。',
    '要判断一个会话还剩多少空间、该不该新开对话，看 usage.percent。',
  ].join('\n')
}

const CHAT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      answer: { type: 'string' },
      files: { type: 'array', items: { type: 'string' } },
      injected_bytes: { type: 'number' },
      message_chars: { type: 'number' },
      truncated: { type: 'boolean' },
      seconds: { type: 'number' },
      session_id: { type: 'string', description: '会话 id，异步取结果时用它' },
      pending: { type: 'boolean', description: 'true 表示这次只提交了任务，回答还没取回' },
      thinking: { type: 'string', description: '「深度思考」开关的处理结果' },
      search: { type: 'string', description: '「智能搜索」开关的处理结果' },
      usage: {
        type: 'object',
        description: '本轮回答的上下文用量，来自 DeepSeek 的 completion 响应。'
          + 'percent 是「对话长度已用」百分比（分母是模型的上下文窗口），text 是页面原文，'
          + '例如「截至本轮，对话长度已用 0%」；input_tokens 是本轮输入 tokens（约等于当时的上下文长度），'
          + 'output_tokens 是回答消耗。只反映最近一次回答时的状态；没抓到响应时这个字段不出现。',
        properties: {
          percent: { type: 'number', description: '已用百分比，0~100' },
          progress: { type: 'number', description: '已用比例，0~1，等于 percent/100' },
          text: { type: 'string', description: 'DeepSeek 页面上的原文，如「截至本轮，对话长度已用 0%」' },
          input_tokens: { type: 'number', description: '本轮输入 tokens（含历史上下文）' },
          output_tokens: { type: 'number', description: '本轮回答输出 tokens' },
          total_tokens: { type: 'number', description: '输入 + 输出' },
          accumulated_token_usage: { type: 'number', description: '响应里的 accumulated_token_usage 原值' },
          cost: { type: 'string', description: '本轮消耗金额原文，如「0.00026 元」' },
        },
        additionalProperties: false,
      },
      error: { type: 'string' },
    },
    required: ['ok'],
  },
  render: (_args, value) => {
    if (!value.ok) return [{ type: 'text', text: `DeepSeek 调用失败：${value.error || '未知错误'}` }]
    const bits = []
    if (value.seconds) bits.push(`${value.seconds.toFixed(1)}s`)
    if (value.files?.length) bits.push(`${value.files.length} 个文件`)
    if (value.message_chars) bits.push(`${value.message_chars} 字符`)
    if (value.truncated) bits.push('被截断')
    if (value.usage && Number.isFinite(Number(value.usage.percent))) bits.push(`上下文已用 ${Number(value.usage.percent).toFixed(2)}%`)
    return [{ type: 'text', text: `DeepSeek 网页版 · ${bits.join(' · ')}\n\n${value.answer || ''}` }]
  },
}

const STATUS_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cdpAlive: { type: 'boolean' },
      port: { type: 'number' },
      pageFound: { type: 'boolean' },
      signedOut: { type: 'boolean' },
      url: { type: 'string' },
      chromeExeExists: { type: 'boolean' },
      profileDirExists: { type: 'boolean' },
      hint: { type: 'string' },
    },
    required: ['cdpAlive', 'port', 'pageFound'],
  },
  render: (_a, v) => [{
    type: 'text',
    text: v.cdpAlive
      ? `DeepSeek：端口 ${v.port} 在线${v.pageFound ? '，页面已就绪' : '，但没有找到聊天页'}${v.signedOut ? '，当前未登录' : ''}`
      : `DeepSeek：端口 ${v.port} 没有响应（下次调用会自动拉起 Chrome）`,
  }],
}

/**
 * 注册工具。
 * @param {object} ctx DSH 上下文
 * @param {object} rawConfig 插件配置
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  let runtimePromise = null
  const getRuntime = () => {
    if (!runtimePromise) runtimePromise = resolveRuntime()
    return runtimePromise
  }

  ctx.tools.register({
    name: 'deepseek_chat',
    description: buildChatDescription(config),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: '要问 DeepSeek 的问题或指令。文本和文件内容合计上限 9 万字符，超了在本地直接报错。',
        },
        session: {
          type: 'string',
          description: '会话 id（上一次调用返回的 session_id）。给 read: true 时用它定位要读哪个会话。',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '随附文件的绝对路径，数量不限，但内容总量要和 prompt 合计在 9 万字符以内。'
            + '内容会被读成文本拼进消息，模型读到的是全文（实测 17KB 文档的中间和末尾标记都能答对）。'
            + '传文件时 prompt 里只写要它做什么，不要把文件内容读出来贴进去。',
        },
        timeout_ms: {
          type: 'number',
          description: `等待上限（毫秒），默认 ${config.timeoutMs}。读大文件时建议调到 300000（88KB 实测约 27 秒）。`,
        },
        wait: {
          type: 'boolean',
          description: '默认 true：发出后等回答再返回。设成 false 就是异步提交——发完立刻返回 session_id，'
            + '不等回答。适合长任务：拿到 id 后过一段时间用 read: true 回来取结果。',
        },
        read: {
          type: 'boolean',
          description: '只读不发送：打开 session 指定的会话，读出它最后一条回答。配合 wait: false 取结果。'
            + '设成 true 时不需要 prompt。',
        },
      },
      required: [],
    },
    output: CHAT_OUTPUT,
    async execute(args, exec) {
      const readOnly = args?.read === true
      const sessionArg = typeof args?.session === 'string' ? args.session : ''
      const timeoutMs = Number(args?.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs
      const runtime = await getRuntime()
      if (readOnly) {
        if (!sessionArg.trim()) throw new Error('read: true 需要同时给 session（上一次调用返回的 session_id）')
        const r = await runScript(runtime, {
          action: 'read',
          session: sessionArg.trim(),
          timeoutMs,
          cdpPort: config.cdpPort,
          chromeExe: config.chromeExe,
          homeUrl: config.homeUrl,
        }, { signal: exec?.signal, timeoutMs })
        if (!r.ok) return { ok: false, ...(r.error ? { error: String(r.error) } : {}) }
        return {
          ok: true,
          answer: String(r.answer ?? ''),
          session_id: String(r.sessionId ?? sessionArg),
          pending: Boolean(r.pending),
          ...(Number.isFinite(Number(r.seconds)) ? { seconds: Number(r.seconds) } : {}),
          ...(mapUsage(r.usage) ? { usage: mapUsage(r.usage) } : {}),
        }
      }
      const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
      if (!prompt.trim()) throw new Error('prompt 不能为空')
      const files = Array.isArray(args?.files) ? args.files.map((f) => String(f ?? '')).filter(Boolean) : []

      const r = await runScript(runtime, {
        prompt,
        files,
        timeoutMs,
        wait: args?.wait !== false,
        cdpPort: config.cdpPort,
        chromeExe: config.chromeExe,
        homeUrl: config.homeUrl,
        autoThinking: config.autoThinking,
        autoSearch: config.autoSearch,
      }, { signal: exec?.signal, timeoutMs })

      if (!r.ok) {
        return { ok: false, ...(r.error ? { error: String(r.error) } : {}) }
      }
      const usage = mapUsage(r.usage)
      return {
        ok: true,
        answer: String(r.answer ?? ''),
        ...(usage ? { usage } : {}),
        ...(Array.isArray(r.files) && r.files.length ? { files: r.files.map(String) } : {}),
        ...(Number.isFinite(Number(r.injected_bytes)) ? { injected_bytes: Number(r.injected_bytes) } : {}),
        ...(Number.isFinite(Number(r.message_chars)) ? { message_chars: Number(r.message_chars) } : {}),
        ...(r.truncated === undefined ? {} : { truncated: Boolean(r.truncated) }),
        ...(Number.isFinite(Number(r.seconds)) ? { seconds: Number(r.seconds) } : {}),
        ...(r.thinking ? { thinking: String(r.thinking) } : {}),
        ...(r.search ? { search: String(r.search) } : {}),
        ...(r.sessionId ? { session_id: String(r.sessionId) } : {}),
        pending: Boolean(r.pending),
      }
    },
  })

  ctx.tools.register({
    name: 'deepseek_status',
    description: '检查 DeepSeek 网页版的 CDP 连接状态：端口是否在监听、页面是否就绪、是否停在登录页。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async execute() {
      const { DeepSeekBridge } = await import('./bridge.mjs')
      const bridge = new DeepSeekBridge({
        port: config.cdpPort,
        chromeExe: config.chromeExe,
        profileDir: config.profileDir,
        homeUrl: config.homeUrl,
        autoLaunch: false,
      })
      const r = await bridge.status()
      const hint = !r.cdpAlive
        ? '端口没有响应；下次 deepseek_chat 会自动拉起 Chrome。'
        : (r.signedOut ? '当前停在登录页，需要在这个窗口里登录一次。' : '')
      return {
        cdpAlive: Boolean(r.cdpAlive),
        port: Number(r.port) || config.cdpPort,
        pageFound: Boolean(r.pageFound),
        ...(r.signedOut === undefined ? {} : { signedOut: Boolean(r.signedOut) }),
        ...(r.url ? { url: String(r.url) } : {}),
        ...(r.chromeExeExists === undefined ? {} : { chromeExeExists: Boolean(r.chromeExeExists) }),
        ...(r.profileDirExists === undefined ? {} : { profileDirExists: Boolean(r.profileDirExists) }),
        ...(hint ? { hint } : {}),
      }
    },
  })
}
