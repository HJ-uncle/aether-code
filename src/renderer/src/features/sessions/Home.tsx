import { type JSX } from 'react'
import type { useSessionController } from './runtime'
import { Composer } from '../composer/Composer'
import './home.css'

export function Home({ controller }: { controller: ReturnType<typeof useSessionController> }): JSX.Element {
  return <div className="work-page work-home">
    <div className="work-page__inner work-home__inner">
      <header className="work-home__heading">
        <h1>工作台</h1>
        <p>描述目标，添加资料，开始协作。</p>
      </header>
      <section className="work-home__start" aria-label="开始新任务">
        <div><Composer controller={controller} home /></div>
      </section>
    </div>
  </div>
}
