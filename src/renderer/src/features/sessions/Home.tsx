import { useRef, type JSX } from 'react'
import { Icon, type IconName } from '@renderer/ui/icons'
import type { useSessionController } from './runtime'
import { Composer } from '../composer/Composer'
import './home.css'

const TEMPLATES: Array<{ title: string; icon: IconName; text: string }> = [
  { title: '开始一个任务', icon: 'sparkles', text: '请帮我完成以下任务，先确认目标和约束，再给出清晰、可执行的结果。\n\n任务目标：\n补充背景：\n期望结果：\n' },
  { title: '调研一个主题', icon: 'search', text: '请帮我调研以下主题，整理关键发现并列出可核对的来源：\n' },
  { title: '起草一份文档', icon: 'pencil', text: '请帮我起草一份文档。\n目标读者：\n文档主题：\n需要包含：' },
  { title: '分析资料', icon: 'graph', text: '请分析我提供的资料，提取关键数据、变化趋势和需要关注的问题。\n重点关注：' },
  { title: '整理行动计划', icon: 'check-all', text: '请将以下目标整理为清晰的行动计划，列出步骤、依赖和交付物：\n' },
  { title: '生成一张图片', icon: 'image', text: '请生成一张图片。\n画面主体：\n风格与氛围：\n画幅比例：\n如需参考图，请附上图片：' }
]

export function Home({ controller }: { controller: ReturnType<typeof useSessionController> }): JSX.Element {
  const composerRef = useRef<HTMLDivElement>(null)
  const insertTemplate = (text: string): void => {
    // A template is a new starting point. Replace the current draft so repeated
    // clicks never create a growing stack of previous templates or stale mentions.
    controller.setDraft(text, [])
    composerRef.current?.querySelector<HTMLElement>('[role="textbox"]')?.focus()
  }
  return <div className="work-page work-home">
    <div className="work-page__inner work-home__inner">
      <header className="work-home__heading">
        <h1>工作台</h1>
        <p>描述目标，添加资料，开始协作。</p>
      </header>
      <section className="work-home__start" aria-label="开始新任务">
        <div ref={composerRef}><Composer controller={controller} home /></div>
        <div className="work-templates" role="group" aria-label="任务模板">
          {TEMPLATES.map(template => <button type="button" key={template.title}
            title={`使用“${template.title}”模板替换当前草稿`} onClick={() => insertTemplate(template.text)}>
            <Icon name={template.icon} size={15} /><span>{template.title}</span>
          </button>)}
        </div>
      </section>
    </div>
  </div>
}
