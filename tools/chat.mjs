#!/usr/bin/env node
/**
 * 问 DeepSeek 网页版并拿回回答。
 *
 *   node tools/chat.mjs --prompt "..." [--file a.c]
 *   echo '{"prompt":"...","files":["/abs/path.c"]}' | node tools/chat.mjs --stdin-json --json
 */

import { DeepSeekBridge, DEFAULT_PORT, DEFAULT_HOME, DEFAULT_CHROME } from '../lib/bridge.mjs'

const HELP = `用法:
  node tools/chat.mjs --prompt "..." [选项]

选项:
  --prompt <文本>        要问的内容
  --file <绝对路径>      随附文件，可重复；内容会被读进消息
  --timeout <毫秒>       等待上限（默认 180000）
  --cdp <端口>           CDP 调试端口（默认 ${DEFAULT_PORT}）
  --exe <路径>           Chrome 主程序
  --site <url>           站点地址
  --no-thinking          关掉「深度思考」
  --search               打开「联网搜索」
  --stdin-json           从 stdin 读 JSON 请求
  --json                 输出 JSON
  -h, --help             显示本帮助
`

const opts = {
  prompt: '',
  files: [],
  timeoutMs: 180000,
  cdp: DEFAULT_PORT,
  exe: DEFAULT_CHROME,
  site: DEFAULT_HOME,
  autoThinking: true,
  autoSearch: false,
  stdinJson: false,
  json: false,
}

const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--prompt': opts.prompt = argv[++i] ?? ''; break
    case '--file': opts.files.push(argv[++i]); break
    case '--timeout': opts.timeoutMs = Number(argv[++i]) || opts.timeoutMs; break
    case '--cdp': case '--cdp-port': opts.cdp = Number(argv[++i]) || DEFAULT_PORT; break
    case '--exe': opts.exe = argv[++i]; break
    case '--site': opts.site = argv[++i]; break
    case '--no-thinking': opts.autoThinking = false; break
    case '--search': opts.autoSearch = true; break
    case '--stdin-json': opts.stdinJson = true; break
    case '--json': opts.json = true; break
    case '-h': case '--help': console.log(HELP); process.exit(0); break
    default:
      if (a.startsWith('-')) { console.error(`未知参数: ${a}\n${HELP}`); process.exit(2) }
  }
}

const out = (obj) => {
  if (opts.json || opts.stdinJson) { console.log(JSON.stringify(obj)); return }
  if (!obj.ok) { console.error(`失败: ${obj.error}`); return }
  console.log(obj.answer)
  console.error(`— ${obj.seconds.toFixed(1)}s  ${obj.message_chars} 字符` +
    (obj.files?.length ? `  文件：${obj.files.join(', ')}` : ''))
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

const bridge = new DeepSeekBridge({
  port: opts.cdp,
  chromeExe: opts.exe,
  homeUrl: opts.site,
  timeoutMs: opts.timeoutMs,
  autoThinking: opts.autoThinking,
  autoSearch: opts.autoSearch,
})

try {
  if (opts.stdinJson) {
    const raw = await readStdin()
    const j = raw.trim() ? JSON.parse(raw) : {}
    if (j.prompt !== undefined) opts.prompt = String(j.prompt)
    if (Array.isArray(j.files)) opts.files = j.files.map((x) => String(x ?? '')).filter(Boolean)
    if (Number(j.timeoutMs) > 0) opts.timeoutMs = Number(j.timeoutMs)
    if (Number(j.cdpPort) > 0) opts.cdp = Number(j.cdpPort)
    if (typeof j.chromeExe === 'string' && j.chromeExe) opts.exe = j.chromeExe
    if (typeof j.homeUrl === 'string' && j.homeUrl) opts.site = j.homeUrl
    if (j.autoThinking !== undefined) opts.autoThinking = Boolean(j.autoThinking)
    if (j.autoSearch !== undefined) opts.autoSearch = Boolean(j.autoSearch)
    if (j.action !== undefined) opts.action = String(j.action)
    if (j.session !== undefined) opts.session = String(j.session)
    if (j.wait !== undefined) opts.wait = j.wait !== false
    bridge.autoThinking = opts.autoThinking
    bridge.autoSearch = opts.autoSearch
  }

  // read 模式：只打开会话读最后一条回答，不发送任何东西
  if (opts.action === 'read') {
    if (!opts.session) {
      out({ ok: false, error: 'read 需要 session（上一次调用返回的 sessionId）' })
      process.exitCode = 1
    } else {
      await bridge.connect()
      const t0 = Date.now()
      const r = await bridge.readSessionAnswer(opts.session, { timeoutMs: opts.timeoutMs })
      out({ ok: true, answer: r.answer, seconds: (Date.now() - t0) / 1000, sessionId: r.sessionId, pending: Boolean(r.pending), usage: r.usage })
    }
  } else if (!opts.prompt || !opts.prompt.trim()) {
    out({ ok: false, error: 'prompt 不能为空' })
    process.exitCode = 1
  } else {
    await bridge.connect()
    const r = await bridge.ask({
      prompt: opts.prompt,
      files: opts.files,
      timeoutMs: opts.timeoutMs,
      wait: opts.wait !== false,
    })
    out({
      ok: true,
      answer: r.answer,
      seconds: r.seconds,
      truncated: Boolean(r.truncated),
      files: r.files,
      injected_bytes: r.injectedBytes,
      message_chars: r.messageChars,
      thinking: r.thinking,
      search: r.search,
      sessionId: r.sessionId,
      pending: Boolean(r.pending),
      usage: r.usage,
    })
  }
} catch (e) {
  out({ ok: false, error: e?.message || String(e) })
  process.exitCode = 1
} finally {
  bridge.close()
}
