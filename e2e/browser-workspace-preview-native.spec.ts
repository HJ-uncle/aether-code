/** Real Electron regression for AI browser_open of an independent task's local HTML.
 * The fixture engine is loopback-only; no resident engine or development server is used. */
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { build, type Plugin } from 'esbuild'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

interface Harness {
  ready: boolean
  error?: string
  result?: { requestId: string; success: boolean; error?: string; output?: string }
  requests: string[]
  readPage(): Promise<Record<string, unknown>>
  capture(): Promise<string>
}

const root = resolve(__dirname, '..')
const artifacts = join(root, '.e2e-tmp', 'browser-workspace-preview-native')
let app: ElectronApplication | undefined

test('AI 打开独立任务 HTML 时在真实浏览器中运行脚本并加载相对资源', async ({}, testInfo) => {
  mkdirSync(artifacts, { recursive: true })
  const fixture = mkdtempSync(join(artifacts, 'case-'))
  const workspace = join(fixture, 'work-home')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'gomoku.html'), `<!doctype html><html><head><meta charset="utf-8">
    <title>Gomoku native preview</title><link rel="stylesheet" href="./gomoku.css"></head>
    <body><main><h1>Native Gomoku</h1><div id="board"></div><p id="status">Waiting for script</p></main>
    <script src="./gomoku.js"></script></body></html>`)
  writeFileSync(join(workspace, 'gomoku.css'), 'body{margin:0;background:rgb(18,52,86);color:white}h1{font-size:28px}#board{width:240px;height:120px;background:rgb(240,200,120)}')
  writeFileSync(join(workspace, 'gomoku.js'), `window.gomokuScriptRan=true;
    document.getElementById('status').textContent='Relative JavaScript executed';
    const board=document.getElementById('board');board.dataset.ready='true';
    for(let i=0;i<9;i++)board.appendChild(document.createElement('button'));`)

  const ports = `(() => {
    let snapshot
    const listeners = new Set()
    return { host: {
      getSnapshot: () => snapshot,
      get baseUrl() { return snapshot?.baseUrl },
      requestSignal: new AbortController().signal,
      setSnapshot: value => { snapshot = value; for (const listener of listeners) listener(value) },
      prepareRequestHeaders: async () => ({}),
      on: (_event, listener) => listeners.add(listener),
      off: (_event, listener) => listeners.delete(listener),
    } }
  })()`
  const controlledPorts: Plugin = { name: 'controlled-engine-host', setup(builder) {
    builder.onResolve({ filter: /(?:^|\/)host$/ }, () => ({ path: 'host', namespace: 'controlled-engine-host' }))
    builder.onLoad({ filter: /^host$/, namespace: 'controlled-engine-host' }, () => ({ contents: `export const engineHost = (${ports}).host` }))
  } }
  const main = join(fixture, 'main.cjs')
  await build({ stdin: { contents: `
    import {app,BrowserWindow} from 'electron';
    import {createServer} from 'node:http';
    import {BrowserService} from ${JSON.stringify(join(root, 'src/main/browser/service.ts'))};
    import {BrowserPreviewServer} from ${JSON.stringify(join(root, 'src/main/browser-preview.ts'))};
    import {BrowserEngineBridge} from ${JSON.stringify(join(root, 'src/main/browser-bridge.ts'))};
    import {workspacePreviewUrl} from ${JSON.stringify(join(root, 'src/main/browser-workspace-preview.ts'))};
    import {engineHost} from './src/main/engine/host';
    app.setPath('userData',${JSON.stringify(join(fixture, 'profile'))});
    app.whenReady().then(async()=>{
      const owner=new BrowserWindow({width:960,height:700,useContentSize:true,show:true,webPreferences:{backgroundThrottling:false}});
      await owner.loadURL('about:blank');
      const workspace=${JSON.stringify(workspace)};
      const pending=[],requests=[];
      const engine=createServer((request,response)=>{
        const url=new URL(request.url??'/','http://engine.test');
        response.setHeader('content-type','application/json');
        if(url.pathname==='/api/v1/workspace/directory'){
          response.end(JSON.stringify({code:200,data:{root:workspace,bindingEpoch:'native-epoch',entries:[]}}));
        }else if(request.method==='POST'&&url.pathname==='/api/v1/browser/clients'){
          response.end(JSON.stringify({code:200,data:{clientId:'client-native',clientToken:'native-token',sessionId:'session-native'}}));
        }else if(request.method==='GET'&&url.pathname==='/api/v1/browser/clients/client-native/commands'){
          const commands=pending.splice(0);
          if(commands.length)response.end(JSON.stringify({code:200,data:{commands}}));
          else{
            const timer=setTimeout(()=>response.end(JSON.stringify({code:200,data:{commands:[]}})),1000);
            request.on('close',()=>clearTimeout(timer));
          }
        }else if(request.method==='POST'&&url.pathname==='/api/v1/browser/clients/client-native/results'){
          let body='';request.on('data',chunk=>{body+=chunk});request.on('end',()=>{
            globalThis.nativePreview.result=JSON.parse(body);response.end(JSON.stringify({code:200,data:{}}));
          });
        }else if(request.method==='DELETE'&&url.pathname==='/api/v1/browser/clients/client-native'){
          response.end(JSON.stringify({code:200,data:{}}));
        }else{response.statusCode=404;response.end(JSON.stringify({code:404,message:'Unexpected fixture route'}));}
      });
      engine.on('request',request=>requests.push(request.url));
      await new Promise(done=>engine.listen(0,'127.0.0.1',done));
      const address=engine.address();if(!address||typeof address==='string')throw new Error('Fixture engine did not bind');
      const baseUrl='http://127.0.0.1:'+address.port;
      engineHost.setSnapshot({mode:'embedded',phase:'ready',baseUrl,port:null,pid:null,adopted:false,entryPath:null,
        runtimeSource:null,version:null,dataDir:null,error:null,updatedAt:1,instanceId:'native-test'});
      const preview=new BrowserPreviewServer();
      const service=new BrowserService(()=>owner,()=>{},(context,url)=>workspacePreviewUrl(context,url,preview));
      service.updateSettings({aiEnabled:true,persistSession:false,zoomFactor:1,defaultViewport:null});
      const bridge=new BrowserEngineBridge(service,()=>{});
      const state=globalThis.nativePreview={
        ready:false,requests,
        async readPage(){
          const tab=service.list()[0];if(!tab)throw new Error('No native browser tab');
          const view=owner.contentView.children.find(child=>child.webContents?.id&&child.webContents.getURL()===tab.url);
          if(!view)throw new Error('No real WebContentsView for '+tab.url);
          return view.webContents.executeJavaScript(\`({
            title:document.title,protocol:location.protocol,url:location.href,
            heading:document.querySelector('h1')?.textContent,status:document.getElementById('status')?.textContent,
            scriptRan:window.gomokuScriptRan===true,boardReady:document.getElementById('board')?.dataset.ready,
            cells:document.querySelectorAll('#board button').length,
            boardColor:getComputedStyle(document.getElementById('board')).backgroundColor,
            resources:performance.getEntriesByType('resource').map(entry=>entry.name)
          })\`);
        },
        async capture(){
          const tab=service.list()[0];
          const view=owner.contentView.children.find(child=>child.webContents?.getURL()===tab.url);
          if(!view)throw new Error('No view to capture');
          return (await view.webContents.capturePage()).toPNG().toString('base64');
        }
      };
      app.on('before-quit',()=>{bridge.dispose();service.dispose();preview.dispose();engine.closeAllConnections();engine.close();});
      const connection=await bridge.connect({sessionId:'session-native',expectedEngine:engineHost.getSnapshot()});
      if(connection.status!=='connected')throw new Error('Bridge connection failed: '+JSON.stringify(connection));
      pending.push({requestId:'open-native',sessionId:'session-native',action:'open',
        args:{url:${JSON.stringify(pathToFileURL(join(workspace, 'gomoku.html')).href)}},expiresAt:null});
      state.ready=true;
    }).catch(error=>{globalThis.nativePreview={ready:true,error:String(error?.stack||error)};});
    app.on('window-all-closed',()=>app.quit());`, resolveDir: root, loader: 'ts' },
    outfile: main, bundle: true, platform: 'node', format: 'cjs', target: 'node22',
    external: ['electron', '@napi-rs/canvas', 'pdfjs-dist', 'exceljs'], plugins: [controlledPorts], logLevel: 'silent' })
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({ args: [main], cwd: root, env })
  await expect.poll(() => app!.evaluate(() => (globalThis as typeof globalThis & { nativePreview?: Harness }).nativePreview?.ready)).toBe(true)
  const startupError = await app.evaluate(() => (globalThis as typeof globalThis & { nativePreview?: Harness }).nativePreview?.error)
  expect(startupError).toBeUndefined()
  await expect.poll(() => app!.evaluate(() => (globalThis as typeof globalThis & { nativePreview?: Harness }).nativePreview?.result?.requestId)).toBe('open-native')
  const result = await app.evaluate(() => (globalThis as typeof globalThis & { nativePreview: Harness }).nativePreview.result)
  expect(result, result?.error).toMatchObject({ requestId: 'open-native', success: true })
  const opened = JSON.parse(result?.output ?? '{}') as { url?: string; title?: string; error?: string }
  expect(opened.error).toBeUndefined()
  expect(new URL(opened.url!).protocol).toBe('http:')
  expect(new URL(opened.url!).hostname).toBe('127.0.0.1')
  expect(opened.url).not.toContain('file:')
  expect(opened.title).toBe('Gomoku native preview')

  await expect.poll(() => app!.evaluate(async () => {
    const page = await (globalThis as typeof globalThis & { nativePreview: Harness }).nativePreview.readPage()
    return page.scriptRan && page.boardColor === 'rgb(240, 200, 120)'
  })).toBe(true)
  const page = await app.evaluate(async () => (globalThis as typeof globalThis & { nativePreview: Harness }).nativePreview.readPage())
  expect(page).toMatchObject({ title: 'Gomoku native preview', protocol: 'http:', heading: 'Native Gomoku',
    status: 'Relative JavaScript executed', scriptRan: true, boardReady: 'true', cells: 9, boardColor: 'rgb(240, 200, 120)' })
  expect(page.resources).toEqual(expect.arrayContaining([expect.stringContaining('/gomoku.css'), expect.stringContaining('/gomoku.js')]))
  const requests = await app.evaluate(() => (globalThis as typeof globalThis & { nativePreview: Harness }).nativePreview.requests)
  expect(requests.some(path => new URL(path, 'http://engine.test').pathname === '/api/v1/workspace/directory')).toBe(true)
  const png = await app.evaluate(async () => (globalThis as typeof globalThis & { nativePreview: Harness }).nativePreview.capture())
  const screenshot = testInfo.outputPath('gomoku-preview.png')
  writeFileSync(screenshot, Buffer.from(png, 'base64'))
  await testInfo.attach('gomoku-native-preview', { path: screenshot, contentType: 'image/png' })
})

test.afterEach(async () => {
  await app?.close()
  app = undefined
})
