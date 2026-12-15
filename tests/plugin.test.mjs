import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, resolveConfig, mapUsage, name, inject } from '../lib/index.js'
import { DeepSeekBridge, buildFileBlock, DEFAULT_PORT, DEFAULT_HOME } from '../lib/bridge.mjs'

/** 记录注册了哪些工具的假 ctx。 */
function fakeCtx() {
  const tools = []
  return {
    tools: { register: (t) => { tools.push(t); return () => {} } },
    registered: tools,
  }
}

test('插件元信息', () => {
  assert.equal(name, 'dsh-deepseek-chat')
  assert.deepEqual(inject, ['tools'])
})

test('resolveConfig 给出可用默认值', () => {
  const c = resolveConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.cdpPort, DEFAULT_PORT)
  assert.ok(c.chromeExe.toLowerCase().endsWith('chrome.exe'))
  assert.equal(c.homeUrl, DEFAULT_HOME)
  assert.equal(c.timeoutMs, 180000)
  assert.equal(c.autoLaunch, true)
  assert.equal(c.appMode, true)
  assert.equal(c.autoThinking, true)
  assert.equal(c.autoSearch, false)
})

test('resolveConfig 接受覆盖，并拒绝无效数值', () => {
  const c = resolveConfig({
    cdpPort: 9447,
    timeoutMs: 90000,
    autoLaunch: false,
    appMode: false,
    autoThinking: false,
    autoSearch: true,
    profileDir: '  D:\\tmp\\ds  ',
  })
  assert.equal(c.cdpPort, 9447)
  assert.equal(c.timeoutMs, 90000)
  assert.equal(c.autoLaunch, false)
  assert.equal(c.appMode, false)
  assert.equal(c.autoThinking, false)
  assert.equal(c.autoSearch, true)
  assert.equal(c.profileDir, 'D:\\tmp\\ds')

  const bad = resolveConfig({ cdpPort: -5, timeoutMs: 'x' })
  assert.equal(bad.cdpPort, DEFAULT_PORT)
  assert.equal(bad.timeoutMs, 180000)
})

test('enabled:false 时一个工具都不注册', () => {
  const ctx = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.registered.length, 0)
})

test('注册 deepseek_chat 与 deepseek_status', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  assert.deepEqual(ctx.registered.map((t) => t.name).sort(), ['deepseek_chat', 'deepseek_status'])
})

test('deepseek_chat 的 schema 声明 prompt / files / timeout_ms / wait / read', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'deepseek_chat')
  // prompt 不再是硬必需：read: true 只读会话、不发送任何东西
  assert.deepEqual(chat.parameters.required ?? [], [])
  assert.equal(chat.parameters.properties.wait.type, 'boolean')
  assert.equal(chat.parameters.properties.read.type, 'boolean')
  assert.equal(chat.parameters.properties.session.type, 'string')
  assert.equal(chat.parameters.properties.prompt.type, 'string')
  assert.equal(chat.parameters.properties.files.type, 'array')
  assert.equal(chat.parameters.properties.files.items.type, 'string')
  assert.equal(chat.parameters.properties.timeout_ms.type, 'number')
  assert.equal(chat.parameters.additionalProperties, false)
})

test('描述里写清注入机制和不占上下文', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'deepseek_chat')
  assert.match(chat.description, /读成文本拼进消息/)
  assert.match(chat.description, /不占你的上下文/)
  assert.match(chat.description, /登录/)
})

test('buildFileBlock 拼出带路径标记的文件块', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-test-'))
  const a = path.join(dir, 'a.c')
  const b = path.join(dir, 'b.h')
  fs.writeFileSync(a, 'int main() { return 0; }')
  fs.writeFileSync(b, '#define X 1')
  try {
    const block = buildFileBlock([a, b])
    assert.match(block.text, /===== 文件：.*a\.c =====/)
    assert.match(block.text, /int main\(\)/)
    assert.match(block.text, /===== 文件结束：a\.c =====/)
    assert.equal(block.names.length, 2)
    assert.ok(block.bytes > 20)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('buildFileBlock 对空输入返回空块', () => {
  assert.deepEqual(buildFileBlock([]), { text: '', bytes: 0, names: [] })
  assert.deepEqual(buildFileBlock(undefined), { text: '', bytes: 0, names: [] })
})

test('buildFileBlock 拒绝相对路径、不存在的文件、目录', () => {
  assert.throws(() => buildFileBlock(['relative.c']), /绝对路径/)
  assert.throws(() => buildFileBlock([path.join(os.tmpdir(), 'definitely-not-here-98765.c')]), /不存在/)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-dir-'))
  try {
    assert.throws(() => buildFileBlock([dir]), /目录/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('ask 拒绝空 prompt', async () => {
  const b = new DeepSeekBridge({ port: 65528 })
  await assert.rejects(() => b.ask({ prompt: '  ' }), /prompt 不能为空/)
})

test('status 在端口不通时如实报告', async () => {
  const b = new DeepSeekBridge({ port: 65527, autoLaunch: false })
  const s = await b.status()
  assert.equal(s.cdpAlive, false)
  assert.equal(s.port, 65527)
  assert.equal(s.pageFound, false)
  assert.equal(typeof s.chromeExeExists, 'boolean')
})

test('mapUsage 把 bridge 的用量转成 snake_case，缺的字段不写', () => {
  const u = mapUsage({
    percent: 0.0066, progress: 6.6e-5, text: '截至本轮，对话长度已用 0%',
    inputTokens: 66, outputTokens: 16, totalTokens: 82,
    accumulatedTokenUsage: 67, cost: '0.00026 元', capturedAt: 1797317523177,
  })
  assert.equal(u.percent, 0.0066)
  assert.equal(u.progress, 6.6e-5)
  assert.equal(u.text, '截至本轮，对话长度已用 0%')
  assert.equal(u.input_tokens, 66)
  assert.equal(u.output_tokens, 16)
  assert.equal(u.total_tokens, 82)
  assert.equal(u.accumulated_token_usage, 67)
  assert.equal(u.cost, '0.00026 元')
  // capturedAt 是内部时间戳，不进工具输出
  assert.equal(u.capturedAt, undefined)
  assert.equal(u.captured_at, undefined)
  assert.equal(mapUsage(null), undefined)
  assert.equal(mapUsage(undefined), undefined)
  // 值为 null / 空串的不写，免得 schema 校验失败
  assert.equal(mapUsage({ inputTokens: null, percent: null, text: '' }), undefined)
})

test('deepseek_chat 的输出 schema 声明 usage 对象', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'deepseek_chat')
  const props = chat.output.schema.properties
  assert.equal(props.usage.type, 'object')
  assert.equal(props.usage.additionalProperties, false)
  assert.deepEqual(Object.keys(props.usage.properties).sort(), [
    'accumulated_token_usage', 'cost', 'input_tokens', 'output_tokens',
    'percent', 'progress', 'text', 'total_tokens',
  ])
  assert.equal(props.usage.properties.percent.type, 'number')
  assert.equal(props.usage.properties.input_tokens.type, 'number')
})

test('描述里说明 usage 各字段的含义', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'deepseek_chat')
  assert.match(chat.description, /usage\.percent/)
  assert.match(chat.description, /上下文窗口/)
  assert.match(chat.description, /input_tokens/)
})

test('render 在拿到 usage 时显示上下文百分比，没拿到时不显示', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'deepseek_chat')
  const withUsage = chat.output.render({}, { ok: true, answer: 'OK', seconds: 7.8, usage: { percent: 0.659 } })
  assert.match(withUsage[0].text, /上下文已用 0\.66%/)
  const without = chat.output.render({}, { ok: true, answer: 'OK', seconds: 7.8 })
  assert.doesNotMatch(without[0].text, /上下文已用/)
})

test('readUsage 从 hook 状态解析出 token、百分比与原文', async () => {
  const b = new DeepSeekBridge({ port: 65533 })
  b.session = {
    evaluate: async () => JSON.stringify({
      accumulated_token_usage: 67,
      footer: { text: '截至本轮，对话长度已用 12%', progress: 0.12 },
      sections: [{ items: [
        { title: '输入', subtitle: '缓存未命中', quantity: '120,000 tokens' },
        { title: '输出', quantity: '23 tokens' },
      ] }],
      cost: [{ value: '0.1 元' }],
      capturedAt: 12345,
    }),
  }
  const u = await b.readUsage()
  assert.equal(u.percent, 12)
  assert.equal(u.progress, 0.12)
  assert.equal(u.text, '截至本轮，对话长度已用 12%')
  assert.equal(u.inputTokens, 120000)
  assert.equal(u.outputTokens, 23)
  assert.equal(u.totalTokens, 120023)
  assert.equal(u.accumulatedTokenUsage, 67)
  assert.equal(u.cost, '0.1 元')

  // capturedAt 为 0：还没抓到本轮的响应
  b.session = { evaluate: async () => JSON.stringify({ capturedAt: 0, footer: null, accumulated_token_usage: null }) }
  assert.equal(await b.readUsage(), null)
  // 页面里没有探针
  b.session = { evaluate: async () => 'null' }
  assert.equal(await b.readUsage(), null)
})

test('DeepSeekBridge 带有用量探针方法', () => {
  assert.equal(typeof DeepSeekBridge.prototype.installUsageHook, 'function')
  assert.equal(typeof DeepSeekBridge.prototype.resetUsage, 'function')
  assert.equal(typeof DeepSeekBridge.prototype.readUsage, 'function')
})
