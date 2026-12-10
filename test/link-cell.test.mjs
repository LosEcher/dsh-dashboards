import test from 'node:test'
import assert from 'node:assert/strict'
import { cellText, isCell, safeHref } from '../lib/link-cell.mjs'

/**
 * 链接 cell 是 TableCard 的契约（2026-12-10）：
 *   {text|label, href} → 可点链接；只有绝对 http(s) 能进 href。
 * 这里咬住纯函数；渲染层只负责把 safeHref 的结果接到 <a> 上。
 */

test('isCell：text / label 都算 cell，字符串与缺文本对象不算', () => {
  assert.equal(isCell({ text: 'x' }), true)
  assert.equal(isCell({ label: 'x' }), true)
  assert.equal(isCell({ text: 'x', href: 'https://a' }), true)
  assert.equal(isCell({ href: 'https://a' }), false, '只有 href 没有文本不算 cell')
  assert.equal(isCell({ text: 1 }), false, '文本必须是字符串')
  assert.equal(isCell('x'), false)
  assert.equal(isCell(3), false)
  assert.equal(isCell(null), false)
  assert.equal(isCell(undefined), false)
  assert.equal(isCell(['text']), false, '数组不算 cell')
})

test('cellText：空值 —、布尔 ✓/—、cell 取 text 优先、label 兜底', () => {
  assert.equal(cellText(null), '—')
  assert.equal(cellText(undefined), '—')
  assert.equal(cellText(true), '✓')
  assert.equal(cellText(false), '—')
  assert.equal(cellText(0), '0')
  assert.equal(cellText('plain'), 'plain')
  assert.equal(cellText({ text: 'x' }), 'x')
  assert.equal(cellText({ label: 'y' }), 'y')
  assert.equal(cellText({ text: 'x', label: 'y' }), 'x', 'text 优先')
  assert.equal(cellText({ status: 'ok' }), '[object Object]', '无文本字段时保持旧行为（String 化）')
})

test('safeHref：绝对 http(s) 通过并规范化', () => {
  assert.equal(safeHref('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c')
  assert.equal(safeHref('http://100.112.77.123:7200'), 'http://100.112.77.123:7200/')
  assert.equal(safeHref('HTTP://example.com'), 'http://example.com/')
  assert.equal(safeHref('  https://example.com/x  '), 'https://example.com/x')
})

test('safeHref：危险/非绝对协议一律 null（不变成链接）', () => {
  for (const bad of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'mailto:a@b.c',
    'file:///etc/passwd',
    'ftp://example.com/x',
    '//evil.example.com/x',
    '/relative/path',
    'relative',
    '#hash',
    'https://example.com/a b',
    'http://',
    'https://',
    '',
    '   ',
  ]) {
    assert.equal(safeHref(bad), null, `应拒绝：${bad}`)
  }
  assert.equal(safeHref(42), null)
  assert.equal(safeHref({ href: 'https://example.com' }), null)
})

test('safeHref + cellText 组合：link cell 的显示文本与 href 各自独立', () => {
  const cell = { text: '打开项目面板', href: 'http://100.112.77.123:7200' }
  assert.equal(cellText(cell), '打开项目面板')
  assert.equal(safeHref(cell.href), 'http://100.112.77.123:7200/')
  assert.equal(safeHref({ text: 'x', href: 'javascript:alert(1)' }.href), null)
})
