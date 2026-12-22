import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

// Execute the real component handlers with inert hooks and a plain JSX tree.
// No DOM, Electron, model, upload, or connection is created by these tests.
const directory = dirname(fileURLToPath(import.meta.url))
const react = {
  forwardRef: render => props => render(props, null),
  lazy: () => () => null,
  Suspense: ({ children }) => children,
  useRef: value => ({ current: value }),
  useState: value => [typeof value === 'function' ? value() : value, () => {}],
  useCallback: fn => fn,
  useMemo: compute => compute(),
  useSyncExternalStore: (subscribe, read) => read(),
  useLayoutEffect: () => {},
  useEffect: () => {}
}
const jsx = (type, props) => ({ type, props })
function load(file, imports = {}) {
  const code = ts.transpileModule(readFileSync(resolve(directory, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX }
  }).outputText
  const exports = {}
  new vm.Script(`(function(require,exports){${code}\n})`).runInThisContext()(name => {
    if (name === 'react') return react
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx }
    return imports[name] ?? {}
  }, exports)
  return exports
}
const composer = load('InputComposer.tsx')
function nodes(value, found = [], seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return found
  seen.add(value)
  if ('type' in value && 'props' in value) found.push(value)
  for (const child of Object.values(value)) nodes(child, found, seen)
  return found
}
const settle = () => new Promise(done => setImmediate(done))

test('sending and stopping remain distinct actions and busy buttons cannot dispatch again', () => {
  let sends = 0, stops = 0
  const send = composer.ComposerSend({ label: '排到下一轮', disabled: false, onClick: () => sends++ })
  const stop = composer.ComposerStop({ disabled: false, onClick: () => stops++ })
  send.props.onClick()
  assert.equal(sends, 1)
  assert.equal(stops, 0)
  stop.props.onClick()
  assert.equal(stops, 1)
  assert.equal(send.props['aria-label'], '排到下一轮')
  assert.equal(send.props.title, '排到下一轮（Enter）')
  assert.equal(stop.props.title, '停止任务')
  for (const button of [
    composer.ComposerSend({ loading: true, loadingLabel: '正在加入下一轮…', disabled: false, onClick: () => sends++ }),
    composer.ComposerStop({ loading: true, disabled: false, onClick: () => stops++ })
  ]) {
    assert.equal(button.props.disabled, true)
    assert.equal(button.props['aria-busy'], true)
    assert.equal(button.props.title.includes('Enter'), false)
    button.props.onClick()
  }
  assert.equal(sends, 1)
  assert.equal(stops, 1)
})

test('the shared input always has an accessible name and preserves a contextual label', () => {
  assert.equal(composer.ComposerInput({ value: '' }).props.ariaLabel, '消息')
  assert.equal(composer.ComposerInput({ value: '', ariaLabel: undefined }).props.ariaLabel, '消息')
  assert.equal(composer.ComposerInput({ value: '', ariaLabel: '任务目标' }).props.ariaLabel, '任务目标')
  assert.equal(composer.ComposerInput({ value: '', ariaLabel: '' }).props.ariaLabel, '')
})

function sessionFixture(overrides = {}, upload, delivery = 'current', draftText = '补充要求', options = {}) {
  const uploads = [], notices = [], deliveries = [], followups = [], followupAttachments = [], removed = [], stops = []
  const draft = { text: draftText, mentions: [] }
  const controller = {
    activeTask: { id: 'task-a', status: 'running' },
    draftSource: 'test-source', messages: [], models: [], pending: [], attachments: [], pendingUploads: [],
    resources: { skills: [], mcpServers: [], knowledgeBases: [] },
    streaming: true, uploading: false, loading: false, historyReady: true, ready: true,
    pendingInitialStart: false, nextTurnQueue: { pendingCount: 0, ready: true, saving: false, state: { entries: [] } },
    agentLocked: true, workspaceLocked: true,
    attachmentsForMentions: () => [],
    addFiles: async files => { uploads.push(files); await upload?.() },
    addProjectMaterial: async () => [],
    addPastedText: async text => ({ path: 'pasted.txt', name: 'pasted.txt', type: 'text/plain', size: text.length }),
    setDraft: () => {}, consumeDraftResources: () => {}, removeAttachment: path => { removed.push(path) }, stop: async () => { stops.push(true) },
    ...overrides
  }
  const { ConversationComposer } = load('../../composer/Composer.tsx', {
    '@renderer/features/conversation/shared/InputComposer': composer,
    '@renderer/features/conversation/shared/context-presentation': { contextPresentation: () => ({ primary: null }), contextPresentationLimit: () => 0 },
    '@renderer/core/engine/source': { getEngineSource: () => 1, isRemoteEngine: () => Boolean(options.remote), subscribeEngineSource: () => () => {} },
    '../materials/material-ui-scope': { currentMaterialTarget: () => null, sameMaterialTarget: () => false, receiveCanvasMaterial: () => () => {}, receiveOpenMaterialLibrary: () => () => {}, useMaterialCatalogue: () => ({ choices: [], loading: false }), NO_PROJECT: '无项目' },
    '@renderer/core/engine/model-selection': { resolveCatalogModel: () => ({ model: undefined }) },
    '@shared/model-kind': { directMediaSlotOf: () => null, isImageModel: () => false, isImageReferenceMime: () => false },
    '@renderer/core/engine/media-turn-draft': { restoreMediaTurnDelegates: () => ({}), selectedMediaTurnModels: () => ({}), mediaTurnDraftIssue: () => '' },
    '@renderer/core/engine/model-settings-request': { canOfferMediaTurnOverrides: async () => false },
    '../conversation/ReferenceNavigation': { useSessionReferenceNavigation: () => null },
    '../conversation/shared/image-conversation': { useImageConversation: () => null },
    '../conversation/shared/resource-mentions': { hasNonResourceContent: value => Boolean(value.text.trim()) },
    '../conversation/shared/attachment-references': {
      attachmentIdentity: file => file.attachmentId ?? file.path,
      attachmentMention: file => ({ source: 'file', origin: 'attachment', path: file.path, displayText: file.name }),
      attachmentReferences: () => [],
      referencesAttachment: () => false
    },
    './attachments': { mergeSessionAttachments: () => [], historyImageReferences: () => [], draftAttachments: () => [], imageDraftHasPrompt: () => true, isDraftImageReference: () => false },
    './upload-send': { useUploadSend: (_eligible, _uploads, _files, _draftKey, submit) => ({ waiting: false, cancel: () => {}, enter: submit }) },
    '../workspace/resource-selection': { sessionResourceSelection: () => [], sessionResourceFollowupChanges: () => false },
    '@renderer/features/conversation/shared/root-followup': {
      rootFollowupRun: () => ({ runId: 'root-a', status: 'running' }),
      rootFollowupAttachmentRequiresNextTurn: (attachments = [], attachmentsSupported, remote = false) =>
        remote || attachmentsSupported === false || attachments.some(file => Boolean(file.remoteUploadId)),
      rootFollowupLimitation: () => '',
      rootFollowupMessage: text => text
    },
    '@renderer/features/conversation/shared/RootFollowup': {
      useRootFollowup: () => ({ delivery, busy: false, pending: null, attachmentsSupported: options.attachmentsSupported ?? overrides.attachmentsSupported ?? true,
        setDelivery: value => deliveries.push(value), submit: async text => { followups.push(text); return { outcome: 'queued' } } })
    },
    '../conversation/shared/useResourceMentions': { useResourceMentions: () => {} },
    '../extensions': { useExtensionMenuItems: () => [] },
    '@renderer/core/toast': { toast: { info: message => notices.push(message) } },
    '../sessions/state': { useSessionDraft: () => draft, getSessionDraft: () => draft, flushSessionDrafts: () => {} }
  })
  const view = ConversationComposer({ controller, rootFollowup: {
    delivery, active: controller.pending.length === 0, waiting: controller.pending.length > 0, busy: false, pending: null,
    attachmentsSupported: options.attachmentsSupported ?? overrides.attachmentsSupported ?? true,
    setDelivery: value => deliveries.push(value),
    submit: async (text, attachments) => { followups.push(text); followupAttachments.push(attachments); return { outcome: 'queued' } }
  } })
  const tree = nodes(view.type(view.props))
  const sendComponent = tree.find(node => node.type === composer.ComposerSend)
  const stopComponent = tree.find(node => node.type === composer.ComposerStop)
  return {
    uploads, notices, deliveries, followups, followupAttachments, removed, stops, tree, view,
    button: tree.find(node => node.props['aria-label'] === '添加附件'),
    send: sendComponent?.type(sendComponent.props),
    stop: stopComponent?.type(stopComponent.props),
    submit: () => tree.find(node => node.type === composer.ComposerInput).props.onSubmit(),
    paste: tree.find(node => node.type === composer.ComposerInput).props.onPasteFiles,
    drop: files => tree.find(node => node.type === composer.InputComposer).props.onDrop({ dataTransfer: { files }, preventDefault() {} }),
    pick: files => tree.find(node => node.type === 'input' && node.props.type === 'file').props.onChange({ target: { files, value: 'chosen' } })
  }
}

test('local running immediate mode keeps attachments in immediate delivery across every route', async () => {
  const files = [{ name: 'sample.txt', size: 12 }]
  for (const route of ['pick', 'paste', 'drop']) {
    const fixture = sessionFixture()
    assert.equal(fixture.button.props.disabled, false)
    assert.equal(fixture.button.props.title, '添加附件')
    fixture[route](files)
    await settle()
    assert.equal(fixture.uploads.length, 1)
    assert.deepEqual(fixture.uploads[0], files)
    assert.deepEqual(fixture.deliveries, [])
    assert.equal(fixture.notices.length, 0)
  }
})

test('remote or unsupported sessions automatically move newly added attachments to the next turn', async () => {
  const files = [{ name: 'sample.txt', size: 12 }]
  for (const options of [{ remote: true }, { attachmentsSupported: false }]) {
    for (const route of ['pick', 'paste', 'drop']) {
      const fixture = sessionFixture({}, undefined, 'current', '补充要求', options)
      assert.equal(fixture.button.props.title, '添加附件（将排到下一轮）')
      fixture[route](files)
      await settle()
      assert.equal(fixture.uploads.length, 1)
      assert.deepEqual(fixture.deliveries, ['next'])
      assert.equal(fixture.notices.length, 0)
    }
  }
})

test('attachment draft edits respect connection readiness without blocking concurrent uploads or queue saving', async () => {
  for (const overrides of [
    { ready: false }, { uploading: true }, { historyReady: false }, { loading: true },
    { pendingInitialStart: true },
    { nextTurnQueue: { pendingCount: 0, saving: true, ready: true } },
    { nextTurnQueue: { pendingCount: 0, saving: false, ready: false } }
  ]) {
    const blocked = 'ready' in overrides && !overrides.ready
    const fixture = sessionFixture(overrides, undefined, 'nextTurnQueue' in overrides ? 'next' : 'current')
    assert.equal(fixture.button.props.disabled, blocked)
    for (const route of ['pick', 'paste', 'drop']) {
      fixture[route]([{ name: 'sample.txt', size: 12 }])
      await settle()
    }
    await settle()
    assert.equal(fixture.uploads.length, blocked ? 0 : 3)
    assert.equal(fixture.notices.length, blocked ? 3 : 0)
    assert.equal(fixture.notices.some(message => message.includes('正在准备任务')), false)
  }
})

test('immediate follow-ups forward workspace attachments and consume their cards on acceptance', async () => {
  const attachment = { path: 'src/a.ts', name: 'a.ts', type: 'text/plain', size: 12, sourceAttachment: true }
  const fixture = sessionFixture({ attachments: [attachment], attachmentsForMentions: () => [attachment], attachmentsSupported: true })
  fixture.submit()
  await settle()
  assert.deepEqual(fixture.followups, ['补充要求'])
  assert.deepEqual(fixture.followupAttachments[0], [attachment])
  // Accepted immediate sends must clear the same cards a deferred send would.
  assert.deepEqual(fixture.removed, ['src/a.ts'])
})

test('attachments are rejected for the immediate channel only when the engine declines them', () => {
  const mentionContext = load('mention-context.ts', {
    '@shared/toolkits': { toolkitName: name => name },
    '@shared/project-material-contract': { formatMaterialBindingsForDisplay: () => '', stripTrailingMaterialBindings: value => value },
    '@shared/delivery-fallback-contract': { stripOriginalDeliveryGuidance: value => value }
  })
  const followup = load('root-followup.ts', { './mention-context': mentionContext })
  const file = { path: 'src/a.ts', name: 'a.ts', type: 'text/plain' }
  assert.equal(followup.rootFollowupLimitation([], [file], false, true), '')
  // An unprobed capability is not a refusal.
  assert.equal(followup.rootFollowupLimitation([], [file], false, undefined), '')
  assert.equal(followup.rootFollowupLimitation([], [file], false, false), '当前引擎版本不支持立即补充附件，请排到下一轮。')
  // Text-only follow-ups stay available on a legacy engine.
  assert.equal(followup.rootFollowupLimitation([], [], false, false), '')
  assert.equal(followup.rootFollowupLimitation([], [{ ...file, remoteUploadId: 'upload-1' }], false, true), '远端附件请排到下一轮发送。')
  assert.equal(followup.rootFollowupAttachmentRequiresNextTurn([file], true, false), false)
  assert.equal(followup.rootFollowupAttachmentRequiresNextTurn([file], undefined, false), false)
  assert.equal(followup.rootFollowupAttachmentRequiresNextTurn([file], false, false), true)
  assert.equal(followup.rootFollowupAttachmentRequiresNextTurn([file], true, true), true)
  assert.equal(followup.rootFollowupAttachmentRequiresNextTurn([{ ...file, remoteUploadId: 'upload-1' }], true, false), true)
})

test('ordinary sending already admitted does not lock immediate text follow-ups', async () => {
  const fixture = sessionFixture()
  assert.equal(fixture.send.props['aria-label'], '立即补充')
  assert.equal(fixture.send.props.disabled, false)
  fixture.send.props.onClick()
  fixture.submit()
  await settle()
  assert.deepEqual(fixture.followups, ['补充要求', '补充要求'])
  assert.equal(fixture.stops.length, 0)
  const empty = sessionFixture({}, undefined, 'current', '')
  assert.equal(empty.send, undefined)
  assert.equal(empty.stop.props['aria-label'], '停止任务')
  empty.stop.props.onClick()
  await settle()
  assert.equal(empty.stops.length, 1)
})

test('approval waiting cannot dispatch to the current run but can enqueue', async () => {
  let queued = 0
  const overrides = { pending: [{ requestId: 'approval' }], enqueueNextTurn: async () => { queued++ } }
  const fixture = sessionFixture(overrides)
  assert.equal(fixture.send.props['aria-label'], '立即补充')
  assert.equal(fixture.send.props.disabled, true)
  fixture.submit()
  assert.equal(fixture.followups.length, 0)
  assert.equal(queued, 0)
  fixture.paste([{ name: 'sample.txt', size: 12 }])
  await settle()
  assert.deepEqual(fixture.deliveries, [])
  const queuedFixture = sessionFixture(overrides, undefined, 'next')
  assert.equal(queuedFixture.send.props['aria-label'], '排到下一轮')
  assert.equal(queuedFixture.send.props.disabled, false)
  queuedFixture.submit()
  await settle()
  assert.equal(queued, 1)
  assert.equal(queuedFixture.followups.length, 0)
})

test('concurrent file routes enqueue independently while an earlier upload is still in flight', async () => {
  let finish
  const pending = new Promise(done => { finish = done })
  const fixture = sessionFixture({}, () => pending)
  fixture.paste([{ name: 'first.txt', size: 12 }])
  fixture.drop([{ name: 'second.txt', size: 12 }])
  await settle()
  assert.equal(fixture.uploads.length, 2)
  assert.deepEqual(fixture.notices, [])
  finish()
  await settle()
})
