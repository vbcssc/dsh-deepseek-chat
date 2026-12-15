/**
 * DeepSeek 网页版（chat.deepseek.com）的 CDP 驱动。
 *
 * 需要登录：这个站没有游客模式，未登录会直接跳到 /sign_in。登录态存在专用
 * Chrome 配置目录里，登一次之后长期复用。
 *
 * 架构和 qwen / minimax 那几个插件一致：插件是薄壳，真正干活的是 tools/chat.mjs
 * 子进程；一次问答可能等几十秒，放主进程会卡住界面。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const DEFAULT_PORT = 9337
export const DEFAULT_HOME = 'https://chat.deepseek.com/'
export const DEFAULT_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

/** 页面选择器集中在这里，改版时只动这一块。 */
const SEL = {
  // 输入框是 textarea，没有 id，class 是哈希（_27c9245）；placeholder 最稳
  composer: 'textarea[placeholder*="发送消息"]',
  // 正文容器带语义类名；思考内容在 .ds-think-content 里，不在这个容器内
  answer: '.ds-assistant-message-main-content',
  // 两个开关都是 .ds-toggle-button，状态在 aria-pressed 上
  toggle: '.ds-toggle-button',
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 一条 CDP 连接。 */
export class CdpSession {
  constructor(ws, target) {
    this.ws = ws
    this.target = target
    this._id = 0
    this._pending = new Map()
    this._closed = false
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
      if (msg.id === undefined) return
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      msg.error
        ? p.reject(new Error(`CDP ${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`))
        : p.resolve(msg.result)
    })
    ws.addEventListener('close', () => {
      this._closed = true
      for (const [, p] of this._pending) p.reject(new Error('CDP socket closed'))
      this._pending.clear()
    })
    ws.addEventListener('error', () => { /* close 事件兜底 */ })
  }

  /** 发一条 CDP 命令。 */
  send(method, params = {}, timeoutMs = 20000) {
    if (this._closed) return Promise.reject(new Error('CDP socket closed'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
        method,
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) }
      catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e) }
    })
  }

  /** 在页面里求值。 */
  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面脚本异常: ' + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 400))
    }
    return r.result?.value
  }

  close() {
    try { this.ws.close() } catch { /* 已关闭 */ }
  }
}

/** CDP 端口是否在监听。 */
export async function isCdpAlive(port, timeoutMs = 1500) {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal })
    clearTimeout(t)
    return r.ok
  } catch {
    return false
  }
}

/** 列出 CDP 页面。 */
export async function listTargets(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json`)
  if (!r.ok) throw new Error(`读取 CDP 页面列表失败（HTTP ${r.status}）`)
  return await r.json()
}

/** 打开一条 WebSocket。 */
function openWebSocket(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const t = setTimeout(() => { try { ws.close() } catch { /* ignore */ } reject(new Error('连接 CDP 超时')) }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(t); resolve(ws) }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('连接 CDP 失败')) }, { once: true })
  })
}

/**
 * 把本地文件拼成一段可注入的消息。
 *
 * DeepSeek 网页版虽然有上传入口，但注入能保证模型看到全文、也省掉附件解析的等待。
 * @param {string[]} files 绝对路径
 * @returns {{ text: string, bytes: number, names: string[] }}
 */
export function buildFileBlock(files) {
  if (!Array.isArray(files) || !files.length) return { text: '', bytes: 0, names: [] }
  const parts = []
  const names = []
  let bytes = 0
  for (const p of files) {
    if (!path.isAbsolute(p)) throw new Error(`files 必须是绝对路径：${p}`)
    if (!fs.existsSync(p)) throw new Error(`文件不存在：${p}`)
    const st = fs.statSync(p)
    if (st.isDirectory()) throw new Error(`files 只接受文件，不接受目录：${p}`)
    const content = fs.readFileSync(p, 'utf8')
    bytes += Buffer.byteLength(content, 'utf8')
    names.push(path.basename(p))
    parts.push(`===== 文件：${p} =====\n${content}\n===== 文件结束：${path.basename(p)} =====`)
  }
  return { text: parts.join('\n\n'), bytes, names }
}

/**
 * 单条消息的字符上限。
 *
 * 实测（2026-12-14，拼真实插件源码做填充，末尾埋标记问模型）：
 * 10 万字符能发出去并读到末尾，10.5 万被拒，页面提示「内容超长，请删减后再试」。
 * 纯重复字符能装更多（20 万通过、40 万被拒），因为 BPE 会把重复串压成很少的 token；
 * 所以限制跟内容有关，不是固定字符数。取 9 万作为给真实代码留余量的上限——
 * 超了在本地就报错，比让服务端静默拒绝更容易排查。
 */
const MAX_INJECT_CHARS = 90000

/**
 * 注入页面的用量探针。
 *
 * DeepSeek 的 `/api/v0/chat/completion` 是 XHR 流式响应，除了正文还带
 * `accumulated_token_usage` 和 `usage_breakdown`：后者有「输入 / 输出各多少 tokens」
 * 以及 `footer.progress`（截至本轮，上下文长度已用掉的比例，0~1）。
 * 这些数字不在 DOM 里，所以 hook XMLHttpRequest 把最近一次 completion 的统计
 * 抄到 `window.__dshUsageHook.last`。
 *
 * 通过 `Page.addScriptToEvaluateOnNewDocument` 安装，导航到新对话后也还在；
 * 每个文档内幂等。
 */
const USAGE_HOOK_SOURCE = String.raw`(() => {
  if (window.__dshUsageHook) return
  const st = { accumulated_token_usage: null, footer: null, sections: null, cost: null, title: '', capturedAt: 0, url: '' }
  window.__dshUsageHook = { installedAt: Date.now(), last: st }
  const grab = (text) => {
    if (!text || typeof text !== 'string') return
    if (text.indexOf('usage_breakdown') < 0 && text.indexOf('accumulated_token_usage') < 0) return
    const lines = text.split('\n')
    let touched = false
    for (const line of lines) {
      if (line.indexOf('data:') !== 0) continue
      let j
      try { j = JSON.parse(line.slice(5).trim()) } catch (e) { continue }
      if (!j || typeof j !== 'object') continue
      if (j.p === 'response' && Array.isArray(j.v)) {
        for (const item of j.v) {
          if (!item || typeof item !== 'object') continue
          if (item.p === 'accumulated_token_usage' && typeof item.v === 'number') { st.accumulated_token_usage = item.v; touched = true }
          if (item.p === 'usage_breakdown' && item.v && typeof item.v === 'object') {
            st.footer = item.v.footer || st.footer
            st.sections = item.v.sections || st.sections
            st.cost = item.v.cost || st.cost
            st.title = item.v.title || st.title
            touched = true
          }
        }
      } else if (j.v && j.v.response && typeof j.v.response.accumulated_token_usage === 'number' && st.accumulated_token_usage === null) {
        st.accumulated_token_usage = j.v.response.accumulated_token_usage
        touched = true
      }
    }
    if (touched) { st.capturedAt = Date.now(); st.url = location.href }
  }
  const P = XMLHttpRequest.prototype
  if (!P.__dshUsageWrapped) {
    const origOpen = P.open
    const origSend = P.send
    P.open = function (method, url) { try { this.__dshUrl = String(url || '') } catch (e) {} return origOpen.apply(this, arguments) }
    P.send = function () {
      try {
        if (/\/chat\/completion/.test(this.__dshUrl || '')) {
          const xhr = this
          xhr.addEventListener('load', () => { try { grab(xhr.responseText) } catch (e) {} })
        }
      } catch (e) {}
      return origSend.apply(this, arguments)
    }
    P.__dshUsageWrapped = true
  }
  try {
    const origFetch = window.fetch
    if (origFetch && !origFetch.__dshUsageWrapped) {
      const wrapped = function () {
        const req = arguments[0]
        const url = typeof req === 'string' ? req : (req && req.url) || ''
        const p = origFetch.apply(this, arguments)
        if (/\/chat\/completion/.test(url)) {
          try {
            p.then((resp) => { try { resp.clone().text().then((t) => { try { grab(t) } catch (e) {} }).catch(() => {}) } catch (e) {} }).catch(() => {})
          } catch (e) {}
        }
        return p
      }
      wrapped.__dshUsageWrapped = true
      window.fetch = wrapped
    }
  } catch (e) {}
})()`

/** DeepSeek 网页版的驱动。 */
export class DeepSeekBridge {
  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_PORT
    this.chromeExe = options.chromeExe ?? DEFAULT_CHROME
    this.profileDir = options.profileDir || DeepSeekBridge.defaultProfileDir()
    this.homeUrl = options.homeUrl ?? DEFAULT_HOME
    this.timeoutMs = options.timeoutMs ?? 180000
    this.autoLaunch = options.autoLaunch !== false
    this.appMode = options.appMode !== false
    /** true = 发送前点亮「深度思考」 */
    this.autoThinking = options.autoThinking !== false
    /** true = 发送前点亮「联网搜索」 */
    this.autoSearch = options.autoSearch === true
    this.session = null
    /** 用量探针是否已经通过 addScriptToEvaluateOnNewDocument 挂上 */
    this._usageHookAdded = false
  }

  static defaultProfileDir() {
    const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local')
    return path.join(local, 'dsh', 'chrome-profile-deepseek')
  }

  /** 确保有带调试端口的页面并连上。 */
  async connect({ launchTimeoutMs = 60000 } = {}) {
    if (!(await isCdpAlive(this.port))) {
      if (!this.autoLaunch) {
        throw new Error(`DeepSeek 没有以调试模式运行（127.0.0.1:${this.port} 无响应）。\n` +
          `请手动启动：\n  "${this.chromeExe}" --user-data-dir="${this.profileDir}" --remote-debugging-port=${this.port} --app=${this.homeUrl}`)
      }
      if (!this.chromeExe || !fs.existsSync(this.chromeExe)) {
        throw new Error(`找不到 Chrome 主程序：${this.chromeExe || '(未配置 chromeExe)'}`)
      }
      fs.mkdirSync(this.profileDir, { recursive: true })
      const child = spawn(this.chromeExe, [
        `--remote-debugging-port=${this.port}`,
        `--user-data-dir=${this.profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        // 窗口被遮挡时 Chrome 会判定页面 hidden；DeepSeek 的虚拟列表在 hidden 下
        // 什么都不渲染，读回答只能拿到空串。这个开关关掉「原生窗口遮挡」计算。
        '--disable-features=CalculateNativeWinOcclusion',
        this.appMode ? `--app=${this.homeUrl}` : this.homeUrl,
      ], { detached: true, stdio: 'ignore' })
      child.unref()
      const deadline = Date.now() + launchTimeoutMs
      while (Date.now() < deadline) {
        if (await isCdpAlive(this.port)) break
        await sleep(600)
      }
      if (!(await isCdpAlive(this.port))) {
        throw new Error(`启动 Chrome 后 ${launchTimeoutMs / 1000}s 内 CDP 仍不可用（端口 ${this.port}）`)
      }
    }

    const targets = await listTargets(this.port)
    const page = targets.find((t) => t.type === 'page' && /deepseek\.com/.test(t.url || ''))
      || targets.find((t) => t.type === 'page')
    if (!page) throw new Error('连上了 CDP，但没有任何页面可以操作')
    const ws = await openWebSocket(page.webSocketDebuggerUrl)
    this.session = new CdpSession(ws, page)
    await this.session.send('Runtime.enable').catch(() => {})
    await this.session.send('Page.enable').catch(() => {})
    // 页面被判成 hidden 时 DeepSeek 的虚拟列表不渲染消息项：发送照常成功，
    // 但读回来全是空的。把窗口提到前台，并让页面认为自己在焦点里。
    await this.session.send('Page.bringToFront').catch(() => {})
    await this.session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
    // 装用量探针：hook 页面的 XHR，把 /chat/completion 响应里的 token 统计留下来
    await this.installUsageHook().catch(() => {})
    return this.session
  }

  /**
   * 装上用量探针（幂等）。
   *
   * 两件事：对当前页面立刻执行一次；再通过 Page.addScriptToEvaluateOnNewDocument
   * 让之后每次导航（新对话是 SPA 导航）产生的新文档也自动装上。
   */
  async installUsageHook() {
    if (!this.session) return false
    if (!this._usageHookAdded) {
      await this.session.send('Page.addScriptToEvaluateOnNewDocument', { source: USAGE_HOOK_SOURCE }).catch(() => {})
      this._usageHookAdded = true
    }
    await this.session.evaluate(USAGE_HOOK_SOURCE).catch(() => {})
    return true
  }

  /** 清空上一次回答留下的用量，免得把它当成本轮的结果。 */
  async resetUsage() {
    await this.session.evaluate(`(() => {
      const h = window.__dshUsageHook
      const st = h && h.last
      if (st) { st.capturedAt = 0; st.accumulated_token_usage = null; st.footer = null; st.sections = null; st.cost = null }
      return true
    })()`).catch(() => {})
  }

  /**
   * 最近一次回答的上下文用量。
   *
   * 来源是页面里 hook 到的 `/api/v0/chat/completion` 响应：
   * - `progress` / `percent`：DeepSeek 自己算的「截至本轮，对话长度已用 x%」，
   *   分母是模型上下文窗口（实测 66 tokens 对应 progress≈6.6e-5，即约 100 万）；
   * - `inputTokens` / `outputTokens`：本轮输入、输出 tokens；
   * - `accumulatedTokenUsage`：响应里的 accumulated_token_usage 原值。
   *
   * 页面刷新、换会话之后还没提问时（capturedAt 为 0）返回 null。
   * @returns {Promise<object|null>}
   */
  async readUsage() {
    if (!this.session) return null
    const raw = await this.session.evaluate(`JSON.stringify((window.__dshUsageHook && window.__dshUsageHook.last) || null)`).catch(() => null)
    if (!raw) return null
    let st
    try { st = JSON.parse(raw) } catch { return null }
    if (!st || !st.capturedAt) return null

    let inputTokens = null
    let outputTokens = null
    const sections = Array.isArray(st.sections) ? st.sections : []
    for (const sec of sections) {
      const items = Array.isArray(sec?.items) ? sec.items : []
      for (const it of items) {
        const m = String(it?.quantity || '').match(/([\d,]+)\s*tokens?/i)
        if (!m) continue
        const n = Number(m[1].replace(/,/g, ''))
        if (!Number.isFinite(n)) continue
        const title = String(it?.title || '')
        if (title.includes('输入')) inputTokens = (inputTokens || 0) + n
        else if (title.includes('输出')) outputTokens = (outputTokens || 0) + n
      }
    }
    const progress = st.footer && Number.isFinite(Number(st.footer.progress)) ? Number(st.footer.progress) : null
    return {
      progress,
      percent: progress === null ? null : progress * 100,
      text: st.footer && st.footer.text ? String(st.footer.text) : '',
      inputTokens,
      outputTokens,
      totalTokens: inputTokens === null && outputTokens === null ? null : (inputTokens || 0) + (outputTokens || 0),
      accumulatedTokenUsage: typeof st.accumulated_token_usage === 'number' ? st.accumulated_token_usage : null,
      cost: Array.isArray(st.cost) && st.cost[0] && st.cost[0].value ? String(st.cost[0].value) : '',
      capturedAt: st.capturedAt || null,
    }
  }

  /** 页面是否被判为不可见——不可见时读不到消息列表。 */
  async isPageHidden() {
    return await this.session.evaluate('document.visibilityState === "hidden"').catch(() => false)
  }

  close() {
    this.session?.close()
    this.session = null
  }

  /** 现在的页面地址。 */
  async currentUrl() {
    return await this.session.evaluate('location.href').catch(() => '')
  }

  /** 是否停在登录页。 */
  async isSignedOut() {
    const url = await this.currentUrl()
    return /\/sign_in/.test(url)
  }

  /** 输入框是否已渲染。 */
  async hasComposer() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEL.composer}')
      if (!el) return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })()`).catch(() => false)
  }

  /**
   * 开一个新对话。
   *
   * DeepSeek 是 SPA，`/` 就是新对话页；导航过去后等输入框出现。
   */
  async newChat({ timeoutMs = 45000 } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.session.send('Page.navigate', { url: this.homeUrl }).catch(() => {})
      const deadline = Date.now() + Math.floor(timeoutMs / 2)
      while (Date.now() < deadline) {
        await sleep(500)
        const url = await this.currentUrl()
        if (/^chrome-error:/.test(url)) break
        if (/\/sign_in/.test(url)) {
          throw new Error('DeepSeek 需要登录。请在这个窗口里登录一次：\n'
            + '  桌面快捷方式「DeepSeek Chat」，或让插件自动拉起的那一个。\n'
            + '登录态会存进专用配置目录，之后不需要再登。')
        }
        if (await this.hasComposer()) {
          await sleep(800)
          return true
        }
      }
    }
    return false
  }

  /** 清空输入框。 */
  async clearComposer() {
    await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEL.composer}')
      if (!el) return false
      el.focus()
      if (el.tagName === 'TEXTAREA') {
        el.select()
      } else {
        const r = document.createRange()
        r.selectNodeContents(el)
        const s = window.getSelection()
        s.removeAllRanges()
        s.addRange(r)
      }
      return true
    })()`).catch(() => {})
    await sleep(150)
    for (const type of ['rawKeyDown', 'keyUp']) {
      await this.session.send('Input.dispatchKeyEvent', {
        type, key: 'Backspace', code: 'Backspace',
        windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
      })
    }
    await sleep(250)
    return await this.composerLength()
  }

  /** 输入框当前文本长度。 */
  async composerLength() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEL.composer}')
      if (!el) return -1
      return el.tagName === 'TEXTAREA' ? el.value.length : el.innerText.length
    })()`).catch(() => -1)
  }

  /**
   * 往输入框里打字。
   *
   * 必须走 `Input.insertText`（真实输入）。直接 `el.value = ...` + 派发 input 事件
   * 页面看着有字，但 React 内部 state 没更新——随后按 Enter 会发送空消息、被忽略，
   * 表现为「输入框里有内容但一直发不出去」。
   */
  async type(text) {
    await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEL.composer}')
      if (el) el.focus()
      return true
    })()`).catch(() => {})
    await sleep(200)
    await this.session.send('Input.insertText', { text }, 60000)
    await sleep(500)
  }

  /** 读某个开关是否开着。label 是「深度思考」或「智能搜索」。 */
  async toggleOn(label) {
    const r = await this.session.evaluate(`(() => {
      const el = [...document.querySelectorAll('${SEL.toggle}')]
        .find((e) => (e.innerText || '').includes(${JSON.stringify(label)}))
      if (!el) return null
      return el.getAttribute('aria-pressed') === 'true'
    })()`).catch(() => null)
    return r === null || r === undefined ? null : Boolean(r)
  }

  /**
   * 摆正某个开关。
   *
   * 这两个开关是 `.ds-toggle-button`，状态在 `aria-pressed` 上，`el.click()` 就能翻。
   * @param {string} label 「深度思考」/「智能搜索」
   * @param {boolean} on
   * @returns {Promise<'already'|'clicked'|'no-button'>}
   */
  async setToggle(label, on) {
    for (let i = 0; i < 20; i++) {
      if ((await this.toggleOn(label)) !== null) break
      await sleep(400)
    }
    const cur = await this.toggleOn(label)
    if (cur === null) return 'no-button'
    if (cur === Boolean(on)) return 'already'
    await this.session.evaluate(`(() => {
      const el = [...document.querySelectorAll('${SEL.toggle}')]
        .find((e) => (e.innerText || '').includes(${JSON.stringify(label)}))
      if (el) el.click()
      return true
    })()`).catch(() => {})
    await sleep(500)
    return 'clicked'
  }

  /** 点发送。
   *
   * 发送按钮是输入框右侧那个圆形主按钮：`div[role="button"].ds-button--filled`。
   * 同一个位置还有一个 `ds-button--iconLabelPrimary`（不是发送），点它没反应。
   *
   * 键盘 Enter 打不通（两种 keyDown 变体都试过，输入框里留着字就是不发），
   * 所以走 el.click()。
   */
  async submit() {
    const r = await this.session.evaluate(`(() => {
      const ta = document.querySelector('${SEL.composer}')
      if (!ta) return 'no-composer'
      const box = ta.getBoundingClientRect()
      // 输入长文本时 textarea 会被撑高，按钮跟着往下跑，所以不能按「同一水平线」找。
      // 判据改成：在输入框右边缘附近、纵向落在输入框下半部到下方 200px 之间。
      const btns = [...document.querySelectorAll('[role="button"].ds-button--filled')].filter((el) => {
        const rr = el.getBoundingClientRect()
        if (!(rr.width > 0 && rr.height > 0)) return false
        return rr.x >= box.x + box.width - 150
          && rr.y >= box.y + box.height * 0.5 - 50
          && rr.y <= box.bottom + 200
      })
      const b = btns[btns.length - 1]
      if (!b) return 'no-button'
      if (b.getAttribute('aria-disabled') === 'true') return 'disabled'
      b.click()
      return 'clicked'
    })()`).catch((e) => 'error:' + e.message)
    if (r === 'no-button') throw new Error('找不到发送按钮（页面结构可能变了）')
    if (r === 'disabled') throw new Error('发送按钮是禁用的：输入框可能是空的')
    await sleep(800)
    return r
  }

  /** 读最后一条回答的正文。 */
  async readAnswer() {
    const raw = await this.session.evaluate(`(() => {
      const blocks = [...document.querySelectorAll('${SEL.answer}')]
      if (!blocks.length) return JSON.stringify({ count: 0, text: '' })
      const last = blocks[blocks.length - 1]
      return JSON.stringify({ count: blocks.length, text: (last.innerText || '').trim() })
    })()`).catch(() => null)
    if (!raw) return { count: 0, text: '' }
    return JSON.parse(raw)
  }

  /** 等回答写完。 */
  async waitAnswer({ baselineCount = 0, timeoutMs = 180000, settleMs = 2500 } = {}) {
    const started = Date.now()
    let lastText = ''
    let stableSince = 0
    while (Date.now() - started < timeoutMs) {
      await sleep(700)
      const { count, text } = await this.readAnswer()
      if (count <= baselineCount || !text) {
        lastText = text
        stableSince = 0
        continue
      }
      if (text !== lastText) {
        lastText = text
        stableSince = Date.now()
        continue
      }
      if (stableSince && Date.now() - stableSince >= settleMs) {
        return { text, truncated: false, seconds: (Date.now() - started) / 1000 }
      }
    }
    if (!lastText) {
      throw new Error(`DeepSeek 没有给出回答（等了 ${Math.round((Date.now() - started) / 1000)}s）。`)
    }
    return { text: lastText, truncated: true, seconds: (Date.now() - started) / 1000 }
  }

  /** 提问并拿回答。 */
  async ask({ prompt, files = [], timeoutMs = this.timeoutMs, newChat = true, wait = true } = {}) {
    const t0 = Date.now()
    if (!prompt || !String(prompt).trim()) throw new Error('prompt 不能为空')
    if (!this.session) await this.connect()

    const block = buildFileBlock(files)
    let message = String(prompt).trim()
    if (block.text) {
      message = `${message}\n\n以下是随附文件的完整内容，请直接阅读：\n\n${block.text}`
    }
    if (message.length > MAX_INJECT_CHARS) {
      throw new Error(`注入内容太长：${message.length} 字符，超过上限 ${MAX_INJECT_CHARS}。` +
        'DeepSeek 网页版单条消息约 10 万字符（真实代码）就会被拒，超出部分不会「部分接收」，' +
        '整条消息直接被退回。请减少文件数量，或只发与问题相关的那几个文件。')
    }

    if (newChat) {
      const ok = await this.newChat()
      if (!ok) throw new Error('没能打开对话页（页面可能卡住或加载失败）')
    } else if (!(await this.hasComposer())) {
      throw new Error('当前页面没有输入框，可能不在对话页')
    }

    const before = await this.readAnswer()
    await this.clearComposer()

    // 新对话会重置这两个开关，所以每次发送前都摆一次
    const thinking = await this.setToggle('深度思考', this.autoThinking).catch(() => 'error')
    const search = await this.setToggle('智能搜索', this.autoSearch).catch(() => 'error')

    await this.resetUsage()
    await this.type(message)
    await this.submit()

    // 不等回答：把会话 id 交回去，调用方稍后用 readSessionAnswer 取结果
    let sid = null
    for (let i = 0; i < 40; i++) {
      await sleep(250)
      sid = await this.currentSessionId()
      if (sid) break
    }
    if (!wait) {
      return {
        answer: '',
        pending: true,
        sessionId: sid,
        seconds: (Date.now() - t0) / 1000,
        injectedBytes: block.bytes,
        files: block.names,
        messageChars: message.length,
        thinking,
        search,
      }
    }

    const waited = await this.waitAnswer({ baselineCount: before.count, timeoutMs })
    // 本轮 completion 响应里的 token 统计（页面 hook 抄下来的）
    const usage = await this.readUsage().catch(() => null)
    return {
      answer: waited.text,
      truncated: waited.truncated,
      sessionId: sid || (await this.currentSessionId()),
      seconds: (Date.now() - t0) / 1000,
      injectedBytes: block.bytes,
      files: block.names,
      messageChars: message.length,
      thinking,
      search,
      ...(usage ? { usage } : {}),
    }
  }

  /**
   * 当前会话 id。DeepSeek 的会话地址形如 /a/chat/s/<id>，id 是十六进制串。
   * @returns {Promise<string|null>} 会话 id；停在首页或登录页时是 null
   */
  async currentSessionId() {
    const url = await this.currentUrl().catch(() => '')
    const m = String(url || '').match(/\/a\/chat\/s\/([0-9a-z-]+)/i)
    if (!m) return null
    const shortId = m[1]
    // 刚发出的会话地址里只有 8 位短 id（如 febbd5ee），完整 id 是 UUID，
    // 只有侧边栏链接里才是完整的。短 id 打不开会话，所以要把完整值找出来。
    if (shortId.length >= 32) return shortId
    const full = await this.session.evaluate(`(() => {
      const href = [...document.querySelectorAll('a[href*="/a/chat/s/"]')]
        .map((a) => a.getAttribute('href') || '')
        .find((h) => h.includes('/a/chat/s/${shortId}'))
      return href ? href.split('/a/chat/s/')[1] : ''
    })()`).catch(() => '')
    return full || shortId
  }

  /**
   * 把可能是短 id 的会话标识补成完整 UUID。
   * @param {string} id 短 id 或完整 id
   * @returns {Promise<string>} 能用来打开会话的 id
   */
  async resolveSessionId(id) {
    const raw = String(id || '').trim()
    if (!raw || raw.length >= 32) return raw
    const full = await this.session.evaluate(`(() => {
      const href = [...document.querySelectorAll('a[href*="/a/chat/s/"]')]
        .map((a) => a.getAttribute('href') || '')
        .find((h) => h.includes('/a/chat/s/${raw}'))
      return href ? href.split('/a/chat/s/')[1] : ''
    })()`).catch(() => '')
    return full || raw
  }

  /**
   * 打开指定会话。
   * @param {string} id 会话 id
   * @returns {Promise<boolean>} 是否确实落到了这个会话
   */
  async openSession(id) {
    if (!id) return false
    const fullId = await this.resolveSessionId(id)
    const base = this.homeUrl.replace(/\/+$/, '').replace(/\/a\/chat\/s\/[0-9a-z-]+$/i, '')
    await this.session.send('Page.navigate', { url: `${base}/a/chat/s/${encodeURIComponent(fullId)}` }).catch(() => {})
    for (let i = 0; i < 60; i++) {
      await sleep(300)
      if (await this.hasComposer()) {
        const cur = await this.currentSessionId()
        return cur === fullId || String(cur || '').startsWith(String(fullId || ''))
      }
    }
    return false
  }

  /**
   * 打开指定会话，读出它最后一条回答。
   *
   * 配合 ask 的 wait: false 使用：先放手发出消息，过一会儿用会话 id 回来取。
   * @param {string} id 会话 id（ask 返回的 sessionId）
   * @param {{timeoutMs?: number}} [opts] 最多等多久
   */
  async readSessionAnswer(id, { timeoutMs = 180000 } = {}) {
    if (!id) throw new Error('读回答需要会话 id（上一次调用返回的 sessionId）')
    if (!(await this.openSession(id))) {
      throw new Error(`打不开会话 ${id}：可能 id 不对，或不在当前账号下`)
    }
    const deadline = Date.now() + timeoutMs
    let last = { count: 0, text: '' }
    let prev = ''
    let stable = 0
    while (Date.now() < deadline) {
      last = await this.readAnswer()
      const text = String(last.text || '')
      if (text) {
        if (text === prev) {
          stable += 1
          if (stable >= 2) break
        } else {
          stable = 0
          prev = text
        }
      }
      await sleep(1200)
    }
    const usage = await this.readUsage().catch(() => null)
    return { answer: last.text || '', sessionId: id, pending: !last.text, ...(usage ? { usage } : {}) }
  }

  /** 状态快照。 */
  async status() {
    const alive = await isCdpAlive(this.port)
    const out = {
      cdpAlive: alive,
      port: this.port,
      chromeExeExists: Boolean(this.chromeExe && fs.existsSync(this.chromeExe)),
      profileDirExists: Boolean(this.profileDir && fs.existsSync(this.profileDir)),
      pageFound: false,
    }
    if (!alive) return out
    try {
      const targets = await listTargets(this.port)
      const page = targets.find((t) => t.type === 'page' && /deepseek\.com/.test(t.url || ''))
      out.pageFound = Boolean(page)
      if (page) {
        out.url = page.url
        out.signedOut = /\/sign_in/.test(page.url)
      }
    } catch (e) {
      out.error = e?.message || String(e)
    }
    return out
  }
}
