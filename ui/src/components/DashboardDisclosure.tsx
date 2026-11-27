import type { ComponentProps, ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { Button } from './ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'

export function DashboardDisclosure({label, children, open, onOpenChange}: {
  label: string
  children: ReactNode
} & Pick<ComponentProps<typeof Collapsible>, 'open' | 'onOpenChange'>) {
  return <Collapsible open={open} onOpenChange={onOpenChange}>
    <CollapsibleTrigger render={<Button variant="ghost" size="xs" className="group/disclosure justify-start"/>}>
      <ChevronRight aria-hidden="true" className="group-aria-expanded/disclosure:rotate-90"/>
      {label}
    </CollapsibleTrigger>
    <CollapsibleContent className="pt-2">{children}</CollapsibleContent>
  </Collapsible>
}
