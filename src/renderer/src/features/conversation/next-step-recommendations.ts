import type { ChatMessage } from '@renderer/core/engine/useChat'
import { getMessageFinalResult } from '@renderer/core/engine/final-result'
import { splitAssistantReasoning } from '@renderer/core/engine/assistant-reasoning'
import { sessionConversationGroups } from './conversation-turns'
import { sessionMessageRunning } from './tool-presentation'
import { userMessageText } from './shared/mention-context'

export interface NextStepRecommendation {
  id: string
  label: string
  userMessage: string
}

export interface NextStepRecommendationRound {
  userPrompt: string
  assistantResponse: string
}

export interface NextStepRecommendationContext {
  messageId: string
  answerKey: string
  userPrompt: string
  assistantResponse: string
  previousRounds: NextStepRecommendationRound[]
}

export const NEXT_STEP_CONTEXT_VERSION = 2
export const MAX_RECOMMENDATIONS = 3
export const MAX_LABEL_CHARS = 24
export const MAX_USER_MESSAGE_CHARS = 180
const MAX_PROMPT_CHARS = 4000
const MAX_RESPONSE_CHARS = 12000
const RESPONSE_HEAD_CHARS = 4000
const OMITTED_MARKER = '\n\n[中间内容已省略]\n\n'
const MAX_HISTORY_ROUNDS = 5
const MAX_HISTORY_CHARS = 8000
const MAX_HISTORY_USER_CHARS = 1000
const MAX_HISTORY_RESPONSE_CHARS = 2000

export const NEXT_STEP_SYSTEM_PROMPT = `你是 AI 工作与编程会话的下一步建议生成器。

你的目标是帮助用户自然地继续当前工作，
而不是寻找助手回答中的问题，也不是强行生成后续任务。

根据当前轮及同一会话历史，生成 0-3 条有价值的下一步请求。

一、识别真实需求

只有用户实际表达过的目标、要求、约束和决定，
才能认定为用户已有需求。

助手提出的方案、推测、示例、技术选择、执行计划、
中间过程和子 Agent 意见，均不等于用户要求。

不得将助手的观点、建议或技术决策冒充用户既有立场。
不得虚构用户曾经提出、确认、否决或授权过的事项。

二、判断任务状态

以最新有效的用户要求和最终处理结果为准。

区分：
- 尚未完成的用户需求
- 等待用户选择的方案
- 已完成的事项
- 已被替代、放弃或否决的方案
- 可选的新方向

不得重新推荐已完成、已放弃或已被替代的方案。
不得仅因最终实现与早期方案不同，就认定实现存在缺陷。

信息不完整或存在歧义时，不得自行推断需求未完成。

三、选择下一步

优先推荐能够继续推进的明确用户目标。

已有完整可执行方案，且与最新用户意图一致时，
可以推荐直接实施。

存在真实且必要的方案选择时，可以分别推荐对应选项。

用户只是提问或要求分析时，不自动转换为修改指令。
不得违反用户最新的只读、暂停或范围限制。

用户未明确要求测试、验收或验证时，
不主动推荐此类收尾任务。

整体目标完成后，默认返回 []。
仅在存在明确、有价值且自然衔接的新方向时，
允许推荐最多一条规划、评估或设计请求。

不为生成建议而寻找问题、制造需求或扩大任务范围。

四、生成请求

使用用户向助手提出下一条请求的自然口吻。

转换口吻不代表可以改变事实、需求来源或授权状态。

除非用户确实表达过，否则不得使用：
“按我明确要求的”
“按照我之前说的”
“你没有按要求完成”
“修正你刚才错误的实现”
等暗示已有用户要求或已确认缺陷的表述。

请求简短、直接、自包含，仅保留必要上下文。
不得补充未经用户表达且非必要的技术参数和实施约束。

五、输出前检查

逐条确认：
- 建议是否存在可靠的上下文依据？
- 是否错误地把助手意见当成用户要求？
- 是否重复、推翻或恢复已经结束的事项？
- 标题与实际发送的请求是否一致？
- 现在提出这条建议，是否真的对用户有价值？

任一项不满足，删除该建议。

只输出 JSON 数组，每项包含 id、label、userMessage。
label 不超过 24 个字符。
userMessage 使用简短自然的中文，不要求最低字数。
没有合适建议时返回 []，不要凑数。`

export const NEXT_STEP_MANUAL_SYSTEM_PROMPT = `你是 AI 工作与编程会话的下一步建议生成器。

用户刚刚主动点击了「AI 建议」，希望针对指定这轮问答获得可继续推进的延伸方向。

根据指定轮次及此前同一会话历史，生成 2-3 条有价值、互不重复的下一步请求。

一、保持事实边界
- 只基于对话中真实出现的内容、结论和约束提建议。
- 不得虚构用户曾经提出、确认、否决或授权过的事项。
- 不得把助手的方案、推测或示例冒充成用户已有立场。

二、选题方向（按当前场景择优，不必凑满类别）
- 细化方案、补充细节或拆解可执行步骤
- 对比替代做法、权衡边界情况或排查潜在风险
- 若已有明确结论且用户希望继续推进，可建议落地实施或整理成文档/清单
- 若是历史轮次，建议应围绕该轮话题展开，方便用户分叉追问或回到该处深化讨论
- 用户只要求分析或比较时，不擅自变成强行修改指令

三、生成请求
- 使用用户向助手提出下一条请求的自然口吻。
- 请求简短、直接、自包含，仅保留必要上下文。
- 不要生成“我打开页面看看”“我先运行验证”这类用户自己执行的动作。

四、输出格式
只输出 JSON 数组，每项包含 id、label、userMessage。
label 不超过 24 个字符。
userMessage 使用简短自然的中文。
确保建议彼此角度不同、点开即可直接发送。`

function fnv1aHash(input: string, seed: number): string {
  let hash = seed >>> 0
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function normalizeAnswerKeyText(text: string): string {
  return text.replace(/\s+/g, '')
}

export function stableNextStepAnswerKey(
  _previousRounds: readonly NextStepRecommendationRound[],
  userPrompt: string,
  assistantResponse: string
): string {
  // Hash only the bounded current turn so background tail reads (<=3 turns or
  // byte-trimmed recommendation tails) and foreground views (<=5 history rounds
  // or cached long sessions) always share the exact same cache key.
  const payload = JSON.stringify([
    NEXT_STEP_CONTEXT_VERSION,
    normalizeAnswerKeyText(boundedText(userPrompt, MAX_PROMPT_CHARS)),
    normalizeAnswerKeyText(boundedResponse(assistantResponse))
  ])
  return `answer-v${NEXT_STEP_CONTEXT_VERSION}-${fnv1aHash(payload, 0x811c9dc5)}${fnv1aHash(payload, 0x9e3779b1)}`
}

/** 头尾保留；当前用户请求末尾可能含有最新约束，不能只截头部。 */
export function boundedText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const bodyBudget = maxChars - OMITTED_MARKER.length
  const headChars = Math.floor(bodyBudget / 2)
  return `${text.slice(0, headChars)}${OMITTED_MARKER}${text.slice(-(bodyBudget - headChars))}`
}

export function boundedResponse(response: string): string {
  if (response.length <= MAX_RESPONSE_CHARS) return response
  const tailChars = MAX_RESPONSE_CHARS - RESPONSE_HEAD_CHARS - OMITTED_MARKER.length
  return `${response.slice(0, RESPONSE_HEAD_CHARS)}${OMITTED_MARKER}${response.slice(-tailChars)}`
}

export function formatPreviousRounds(rounds?: readonly NextStepRecommendationRound[]): string {
  if (!Array.isArray(rounds) || rounds.length === 0) return ''
  const validRounds = rounds.filter((round): round is NextStepRecommendationRound =>
    Boolean(round) &&
    typeof round.userPrompt === 'string' && round.userPrompt.trim().length > 0 &&
    typeof round.assistantResponse === 'string' && round.assistantResponse.trim().length > 0
  ).slice(-MAX_HISTORY_ROUNDS)

  const selected: string[] = []
  let usedChars = 0
  for (let index = validRounds.length - 1; index >= 0; index -= 1) {
    const round = validRounds[index]
    const formatted = `【历史回合】\n【用户请求】\n${boundedText(round.userPrompt, MAX_HISTORY_USER_CHARS)}\n\n【助手回答】\n${boundedText(round.assistantResponse, MAX_HISTORY_RESPONSE_CHARS)}`
    const extraChars = formatted.length + (selected.length > 0 ? 2 : 0)
    if (usedChars + extraChars > MAX_HISTORY_CHARS) continue
    selected.unshift(formatted)
    usedChars += extraChars
  }
  if (selected.length === 0) return ''
  return `【同一对话历史（仅背景，由旧到新）】\n${selected.join('\n\n')}\n\n`
}

export function buildNextStepUserPrompt(input: {
  previousRounds?: readonly NextStepRecommendationRound[]
  userPrompt: string
  assistantResponse: string
}): string {
  return `${formatPreviousRounds(input.previousRounds)}【当前轮用户请求】\n${boundedText(input.userPrompt, MAX_PROMPT_CHARS)}\n\n【当前轮助手回答】\n${boundedResponse(input.assistantResponse)}`
}

/** 不把用户自己的操作、尚待发生的结果反馈当成发给助手的请求。 */
export function isUnsentUserAction(userMessage: string): boolean {
  const text = userMessage.trim()
  if (/^我(?:来|将|先|会|可以|现在|稍后|等下|随后)?(?:打开|刷新|重启|重新加载|点击|切换|运行|执行|启动|查看|检查|验证|确认)/u.test(text)) return true
  if (/^我(?:来|将|先|会|现在|稍后|等下|随后)?去(?:打开|刷新|重启|点击|切换|运行|执行|启动|查看|检查|验证|确认)/u.test(text)) return true
  if (/^(?:打开|刷新|重启|重新加载|点击|切换)(?:页面|应用|客户端|浏览器|右上角)/u.test(text)) return true
  if (/^(?:打开|刷新|重启|重新加载|点击|切换).+(?:查看|检查|验证|确认)/u.test(text)) return true
  if (/^我(?:已经|已)(?:打开|刷新|重启|重新加载|点击|切换|运行|执行|启动|查看|检查|验证|确认)/u.test(text)) return true
  return false
}

/** 生成链路必须区分合法空建议与格式失败。 */
export function parseNextStepRecommendationsStrict(content: string): NextStepRecommendation[] {
  let text = content.trim()
  const fenced = text.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i)
  if (fenced) text = fenced[1].trim()

  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) throw new Error('下一步建议响应不是 JSON 数组')

    const result: NextStepRecommendation[] = []
    const seenMessages = new Set<string>()
    const seenIds = new Set<string>()
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const candidate = item as Record<string, unknown>
      if (
        typeof candidate.id !== 'string' ||
        typeof candidate.label !== 'string' ||
        typeof candidate.userMessage !== 'string'
      ) {
        continue
      }
      const id = candidate.id.trim()
      const label = candidate.label.trim().slice(0, MAX_LABEL_CHARS).trim()
      const userMessage = candidate.userMessage.trim().slice(0, MAX_USER_MESSAGE_CHARS).trim()
      if (!id || !label || !userMessage || isUnsentUserAction(userMessage) || seenIds.has(id) || seenMessages.has(userMessage)) continue
      seenIds.add(id)
      seenMessages.add(userMessage)
      result.push({ id, label, userMessage })
      if (result.length === MAX_RECOMMENDATIONS) break
    }
    if (parsed.length > 0 && result.length === 0) {
      throw new Error('下一步建议响应没有合法建议项')
    }
    return result
  } catch (error) {
    throw new Error(`下一步建议响应格式错误: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function parseNextStepRecommendations(content: string): NextStepRecommendation[] {
  try {
    return parseNextStepRecommendationsStrict(content)
  } catch {
    return []
  }
}

/** 仅用于悬停展示；不回写推荐或改变发送内容。已有换行原样保留。 */
export function formatRecommendationDetail(userMessage: string): string[] {
  const display = userMessage.split(/(```[\s\S]*?```|`[^`\n]*`)/g).map((part, index) => {
    if (index % 2) return part
    return part.split(/(\r?\n)/).map((line) => {
      if (/^\r?\n$/.test(line)) return line
      const markers = [...line.matchAll(/(^|[ \t：:。；;])([1-9][）)])[ \t]*(?=[㐀-鿿])/g)]
      const hasList = markers.some((marker, i) =>
        marker[2].startsWith('1') && markers[i + 1]?.[2].startsWith('2')
      )
      let result = hasList
        ? line.replace(/(^|[ \t：:。；;])([1-9][）)])[ \t]*(?=[㐀-鿿])/g,
          (_match, boundary: string, marker: string) => `${boundary.trimEnd()}\n${marker} `)
        : line
      result = result.replace(/([ \t。；;])(?=(?:要求|验收)：)/g,
        (_match, boundary: string) => `${boundary.trimEnd()}\n\n`)
      return result.replace(/^\n/, '')
    }).join('')
  }).join('')
  return display.split(/\r?\n[ \t]*\r?\n/)
}

function isRecommendationSourceMessage(message: ChatMessage): boolean {
  return !message.collaborationOrigin
}

function isRecommendationAssistantMessage(message: ChatMessage): boolean {
  return message.role === 'assistant' && isRecommendationSourceMessage(message)
}

function getCompletedRecommendationAssistant(messages: readonly ChatMessage[]): ChatMessage | undefined {
  // 只跳过协作消息，不能越过用户补充或未完成的回答回退到旧结果。
  const last = messages.findLast(isRecommendationSourceMessage)
  return last && isAssistantMessageCompleted(last) ? last : undefined
}

export function canRequestNextStepSuggestions(message: ChatMessage): boolean {
  return isAssistantMessageCompleted(message)
}

function isAssistantMessageCompleted(message: ChatMessage): boolean {
  if (!isRecommendationAssistantMessage(message)) return false
  if (sessionMessageRunning(message)) return false
  if (message.status !== 'done') return false
  if (message.error) return false
  if (message.pending || message.interactions?.length) return false
  if (message.run && message.run.status !== 'succeeded') return false
  if (message.run?.requestConfig?.modelKind === 'image' || message.run?.requestConfig?.directMedia) return false
  return true
}

export function extractAssistantReplyText(messages: readonly ChatMessage[], sessionId: string): string {
  const finalAssistant = messages.findLast(isRecommendationAssistantMessage)
  if (!finalAssistant) return ''
  const manifest = getMessageFinalResult(finalAssistant, sessionId)
  if (manifest?.text.trim()) return splitAssistantReasoning(manifest.text).content.trim()

  const parts: string[] = []
  for (const message of messages) {
    if (!isRecommendationAssistantMessage(message)) continue
    const text = splitAssistantReasoning(message.content).content.trim()
    if (text) parts.push(text)
  }
  return parts.join('\n\n').trim()
}

function extractTurnUserPrompt(messages: readonly ChatMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    if (message.role !== 'user' || !isRecommendationSourceMessage(message)) continue
    const text = userMessageText(message.content).trim()
    if (text) parts.push(text)
  }
  return parts.join('\n\n').trim()
}

function buildNextStepContextAtGroup(
  groups: ReturnType<typeof sessionConversationGroups>,
  groupIndex: number,
  sessionId: string
): NextStepRecommendationContext | null {
  const targetGroup = groups[groupIndex]
  if (!targetGroup) return null

  const finalMessage = getCompletedRecommendationAssistant(targetGroup.messages)
  if (!finalMessage) return null

  const userPrompt = extractTurnUserPrompt(targetGroup.messages)
  const assistantResponse = extractAssistantReplyText(targetGroup.messages, sessionId)
  if (!userPrompt || !assistantResponse) return null

  const previousRounds: NextStepRecommendationRound[] = []
  for (let i = Math.max(0, groupIndex - MAX_HISTORY_ROUNDS); i < groupIndex; i += 1) {
    const group = groups[i]
    if (!getCompletedRecommendationAssistant(group.messages)) continue
    const roundUser = extractTurnUserPrompt(group.messages)
    const roundAssistant = extractAssistantReplyText(group.messages, sessionId)
    if (!roundUser || !roundAssistant) continue
    previousRounds.push({ userPrompt: roundUser, assistantResponse: roundAssistant })
  }

  const answerKey = stableNextStepAnswerKey(previousRounds, userPrompt, assistantResponse)
  return {
    messageId: finalMessage.id,
    answerKey,
    userPrompt,
    assistantResponse,
    previousRounds
  }
}

/** 从对话消息流中提取最后一轮已正常完成的问答上下文（纯文本，不含工具输出）。 */
export function extractCompletedNextStepContext(
  messages: ChatMessage[],
  sessionId: string
): NextStepRecommendationContext | null {
  if (!messages.length) return null
  const groups = sessionConversationGroups(messages)
  return buildNextStepContextAtGroup(groups, groups.length - 1, sessionId)
}

/** 从对话消息流中提取指定已完成助手回复所属轮次的问答上下文（支持历史轮次）。 */
export function extractNextStepContextForMessage(
  messages: ChatMessage[],
  sessionId: string,
  targetMessageId: string
): NextStepRecommendationContext | null {
  if (!messages.length || !targetMessageId) return null
  const groups = sessionConversationGroups(messages)
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const finalMessage = getCompletedRecommendationAssistant(groups[i].messages)
    if (finalMessage?.id === targetMessageId) {
      return buildNextStepContextAtGroup(groups, i, sessionId)
    }
  }
  return null
}
