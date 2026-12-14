import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, resolveConfig, name, inject } from '../lib/index.js'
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
