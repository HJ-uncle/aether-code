import { describe, expect, it } from 'vitest'
import { cleanTerminalOutput } from '../ansi'

describe('cleanTerminalOutput', () => {
  it('returns plain text untouched including tabs and newlines', () => {
    const plain = 'line 1\n\tindented\nline 3'
    expect(cleanTerminalOutput(plain)).toBe(plain)
  })

  it('strips ConPTY OSC, CSI SGR, cursor moves, and DEC private mode sequences', () => {
    const raw =
      '\x1b]0;C:\\Windows\\System32\\cmd.exe\x07' +
      '\x1b]9;4;1;50\x1b\\' +
      '\x1b[?25l\x1b[?9001h\x1b[2J\x1b[H' +
      '\x1b[1;32mPASS\x1b[0m \x1b[38;2;120;200;255msrc/app.test.ts\x1b[0m' +
      '\x1b[?25h\x1b(B\x1b='
    expect(cleanTerminalOutput(raw)).toBe('PASS src/app.test.ts')
  })

  it('preserves Chinese characters and emoji across ANSI sequences', () => {
    const raw = '\x1b[36m正在构建\x1b[0m 🚀 \x1b[32m完成！✅\x1b[0m\t耗时 1.2s\n中文第二行 🎉'
    expect(cleanTerminalOutput(raw)).toBe('正在构建 🚀 完成！✅\t耗时 1.2s\n中文第二行 🎉')
  })

  it('normalizes CRLF and reduces bare CR progress bar overwrites on the same line', () => {
    const raw =
      'Header\r\n' +
      'Downloading 10% [==        ]\r' +
      'Downloading 50% [=====     ]\r' +
      'Downloading 100% [==========]\r\n' +
      'Building...\r\x1b[2KDone\r\r\n' +
      'Tail progress 80%\r'
    expect(cleanTerminalOutput(raw)).toBe(
      'Header\nDownloading 100% [==========]\nDone\nTail progress 80%'
    )
  })

  it('applies backspace controls safely for ASCII, Chinese, and emoji code points', () => {
    expect(cleanTerminalOutput('abc\bd')).toBe('abd')
    expect(cleanTerminalOutput('Progress: 10%\b\b\b20%')).toBe('Progress: 20%')
    expect(cleanTerminalOutput('你好😀\b世界')).toBe('你好世界')
    expect(cleanTerminalOutput('line1\n\b\bline2')).toBe('line1\nline2')
  })

  it('strips extraneous C0/C1 control characters without removing newlines or tabs', () => {
    const raw = 'a\x00\x07\x0b\x0c\x1f\x7fb\x85c\t\nd'
    expect(cleanTerminalOutput(raw)).toBe('abc\t\nd')
  })
})
