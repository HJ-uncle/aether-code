import { createContext, useContext, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { quietToolIcon } from './quiet-tool-icon'
import { toolDisplayName } from './tool-names'

export const OpenTurnDeliverables = createContext<(() => void) | null>(null)

function deliveryCount(result: string): number | null {
  // Count the accepted files, not the requested ones. Older receipts may lack a list.
  let receipt: unknown
  try { receipt = JSON.parse(result) } catch { return null }
  if (!receipt || typeof receipt !== 'object' || !('status' in receipt) || receipt.status !== 'staged' ||
    !('items' in receipt) || !Array.isArray(receipt.items) || receipt.items.length > 16 ||
    receipt.items.some(item => !item || typeof item !== 'object' || item.error)) return null
  return receipt.items.length
}

export function DeliveryReceipt({ id, result }: { id: string; result: string }): JSX.Element {
  const open = useContext(OpenTurnDeliverables)
  const count = deliveryCount(result)
  return <div className="compact-tool-row--quiet delivery-receipt" data-tool-id={id} data-tool-state="done">
    <span className="logline__icon" aria-hidden="true"><Icon name={quietToolIcon('deliver_files')} size={13} /></span>
    <span className="logline__name">{toolDisplayName('deliver_files')}</span>
    <span>{count === null ? '未能确认登记结果' : count === 0 ? '已清空交付清单' : <>
      已登记 {count} 个文件，在「{open ? <button type="button" className="delivery-receipt__link" onClick={open}>成果</button> : '成果'}」中查看
    </>}</span>
  </div>
}
