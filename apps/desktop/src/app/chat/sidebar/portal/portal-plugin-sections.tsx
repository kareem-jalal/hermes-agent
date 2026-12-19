import { useStore } from '@nanostores/react'
import { useEffect, useRef, useState } from 'react'

import { SIDEBAR_SECTION_AREA, type SidebarSectionContribution } from '@/app/routes'
import { ContribBoundary, ContribRender } from '@/contrib/react/boundary'
import { useContributions } from '@/contrib/react/use-contributions'
import { registry } from '@/contrib/registry'
import type { Contribution } from '@/contrib/types'
import { persistBoolean, storedBoolean } from '@/lib/storage'
import { $interfaceMode, shownInMode } from '@/store/interface-mode'

import { PortalSectionHeader } from './portal-section-header'

interface SectionProps {
  reveal: { id: string } | null
  data: SidebarSectionContribution
  id: string
  render: NonNullable<Contribution['render']>
}

function PluginSection({ data, id, render, reveal }: SectionProps) {
  const ref = useRef<HTMLElement>(null)
  const key = `hermes.desktop.sidebar.section.${id}.open`
  const [open, setOpen] = useState(() => storedBoolean(key, !data.defaultCollapsed))
  useEffect(() => {
    if (reveal?.id === id) {
      persistBoolean(key, true)
      setOpen(true)
      ref.current?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [id, key, reveal])
  const toggle = () => {
    persistBoolean(key, !open)
    setOpen(!open)
  }

  return (
    <section className="portal-section" data-open={open} data-section-id={id} data-slot="plugin-section" ref={ref}>
      <PortalSectionHeader label={data.label} onToggle={toggle} open={open} />
      {open && (
        <div className="portal-section-body overflow-auto">
          <ContribBoundary id={id} variant="chip">
            <ContribRender render={render} />
          </ContribBoundary>
        </div>
      )}
    </section>
  )
}

interface SectionsProps {
  reveal: { id: string } | null
  position: 'top' | 'bottom'
}

export function PortalPluginSections({ position, reveal }: SectionsProps) {
  const items = useContributions(SIDEBAR_SECTION_AREA)
  const mode = useStore($interfaceMode)

  return items.map(item => {
    const data = item.data as SidebarSectionContribution | undefined
    if (!item.render || typeof data?.label !== 'string' || !data.label.trim() ||
      (data.position ?? 'bottom') !== position || !shownInMode(mode)(data)) {
      return null
    }

    return <PluginSection data={data} id={item.id} key={registry.registrationKey(item)} render={item.render} reveal={reveal} />
  })
}
