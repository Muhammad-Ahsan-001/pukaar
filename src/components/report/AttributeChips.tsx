// Legacy name kept for existing hosts (MePage, older cards): the chips now live in components/attributes (W5).
import type { AttributeMap } from '../../lib/attributes'
import { AttrChips } from '../attributes/AttrChips'

/** Icon-first chips for report attributes (pin sheet, dashboard card, report summary). */
export function AttributeChips(p: { attributes: AttributeMap | null | undefined; compact?: boolean; max?: number; className?: string }) {
  return <AttrChips attributes={p.attributes} compact={p.compact} max={p.max} className={p.className} />
}
