/**
 * 零依赖终端输出清洗：剥离 ANSI/VT/ConPTY 控制序列，归约 `\r` 进度条同行覆写与 `\b` 退格，
 * 保留 `\n`、`\t` 与完整 Unicode（含中文与 emoji）。
 */

// 快速路径：不含 ESC、\r、\b 及其他 C0/C1 控制字符（保留 \t=0x09 与 \n=0x0a）时直接返回原文
// eslint-disable-next-line no-control-regex
const NEEDS_CLEAN_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/

// OSC: ESC ] ... BEL / ESC \ / ST(0x9c)
// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g

// DCS / SOS / PM / APC: ESC (P|X|^|_) ... ESC \ / ST(0x9c)
// eslint-disable-next-line no-control-regex
const DCS_RE = /\x1b[PX^_][^\x1b\x9c]*(?:\x1b\\|\x9c)/g

// CSI (7-bit ESC [ 或 8-bit 0x9b): 涵盖 SGR、光标定位、清行、DEC 私有模式（如 ?25l/?25h）
// eslint-disable-next-line no-control-regex
const CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g

// 3 字节 ESC 序列（字符集切换如 ESC ( B、ESC ) 0、DEC 行属性 ESC # 8 等）
// eslint-disable-next-line no-control-regex
const ESC_3BYTE_RE = /\x1b[()#%*+\-./][\x20-\x7e]/g

// 其余 2 字节 ESC 序列（如 ESC =, ESC >, ESC 7, ESC 8, ESC M, ESC c 等）
// eslint-disable-next-line no-control-regex
const ESC_2BYTE_RE = /\x1b[\x20-\x7e]/g

// 其余无关控制字符（保留 \b=0x08, \t=0x09, \n=0x0a, \r=0x0d）
// eslint-disable-next-line no-control-regex
const EXTRA_CONTROL_RE = /[\x00-\x07\x0b\x0c\x0e-\x1f\x7f-\x9f]/g

function processLineControls(line: string): string {
  if (!line.includes('\r') && !line.includes('\b')) return line
  const chars: string[] = []
  let pendingCarriageReturn = false
  for (const ch of line) {
    if (ch === '\r') {
      pendingCarriageReturn = true
      continue
    }
    if (ch === '\b') {
      if (!pendingCarriageReturn && chars.length > 0) chars.pop()
      continue
    }
    if (pendingCarriageReturn) {
      chars.length = 0
      pendingCarriageReturn = false
    }
    chars.push(ch)
  }
  return chars.join('')
}

/**
 * 清洗终端输出文本：
 * - 剥离 OSC、DCS/PM/APC、CSI、ESC 双/三字节转义及多余控制字符（保留 `\n`、`\t`）
 * - 规范化 `\r\n` 为 `\n`
 * - 对裸 `\r`（进度条同行覆写）归约覆盖当前行内容；行尾孤立 `\r` 保留前文不清空
 * - 处理 `\b` 退格（按 Unicode 码点退格，不截断 emoji/代理对）
 */
export function cleanTerminalOutput(text: string): string {
  if (!text || !NEEDS_CLEAN_RE.test(text)) return text

  const stripped = text
    .replace(OSC_RE, '')
    .replace(DCS_RE, '')
    .replace(CSI_RE, '')
    .replace(ESC_3BYTE_RE, '')
    .replace(ESC_2BYTE_RE, '')
    .replace(EXTRA_CONTROL_RE, '')
    .replace(/\r\n/g, '\n')

  if (!stripped.includes('\r') && !stripped.includes('\b')) return stripped

  return stripped.split('\n').map(processLineControls).join('\n')
}
