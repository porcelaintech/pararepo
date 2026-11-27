import type { ComponentPropsWithoutRef } from 'react'

export function BoardRow({ className, children, ...props }: ComponentPropsWithoutRef<'button'>) {
  return <button type="button" className={className ? 'board-row ' + className : 'board-row'} {...props}>
    <span className="board-row-content">{children}</span>
  </button>
}
