import { useEffect, useRef, type JSX } from 'react'
import { currentEditorThemeName, refreshEditorTheme } from '@renderer/core/editor/editor-theme'
import { monaco, setupMonacoEnvironment } from '@renderer/core/editor/monaco-setup'
import { watchTheme } from '@renderer/core/theme/palette'
import './json-code-editor.css'

export interface JsonCodeEditorProps {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  ariaLabel: string
  className?: string
  testId?: string
}

/** Shared lightweight Monaco JSON editor used by settings panels (MCP, aether.json). */
export function JsonCodeEditor({
  value,
  onChange,
  disabled = false,
  ariaLabel,
  className,
  testId
}: JsonCodeEditorProps): JSX.Element {
  const container = useRef<HTMLDivElement>(null)
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const latest = useRef({ value, onChange, disabled, ariaLabel })
  latest.current = { value, onChange, disabled, ariaLabel }

  useEffect(() => {
    const host = container.current
    if (!host) return
    setupMonacoEnvironment()
    const unwatchTheme = watchTheme(refreshEditorTheme)
    const model = monaco.editor.createModel(latest.current.value, 'json')
    model.updateOptions({ tabSize: 2, insertSpaces: true })
    const instance = monaco.editor.create(host, {
      model,
      theme: currentEditorThemeName(),
      automaticLayout: true,
      ariaLabel: latest.current.ariaLabel,
      editContext: false,
      tabFocusMode: true,
      readOnly: latest.current.disabled,
      domReadOnly: latest.current.disabled,
      minimap: { enabled: false },
      lineNumbers: 'off',
      folding: false,
      lineDecorationsWidth: 12,
      overviewRulerLanes: 0,
      renderLineHighlight: 'none',
      scrollBeyondLastLine: false,
      scrollbar: { alwaysConsumeMouseWheel: false },
      wordWrap: 'on',
      fontFamily: getComputedStyle(host).fontFamily,
      fontSize: 12,
      lineHeight: 20,
      padding: { top: 12, bottom: 12 }
    })
    editor.current = instance
    const subscription = model.onDidChangeContent((event) => {
      if (!event.isFlush && !latest.current.disabled) {
        latest.current.onChange(model.getValue(undefined, true))
      }
    })
    return () => {
      subscription.dispose()
      unwatchTheme()
      editor.current = null
      instance.dispose()
      model.dispose()
    }
  }, [])

  useEffect(() => {
    const model = editor.current?.getModel()
    if (model && model.getValue(undefined, true) !== value) {
      model.setValue(value)
    }
  }, [value])

  useEffect(() => {
    editor.current?.updateOptions({
      readOnly: disabled,
      domReadOnly: disabled,
      ariaLabel
    })
  }, [disabled, ariaLabel])

  const classes = className ? `json-code-editor ${className}` : 'json-code-editor'
  return <div ref={container} className={classes} data-testid={testId} inert={disabled || undefined} />
}
