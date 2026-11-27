import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from './components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from './components/ui/card'
import type { TreeRepo } from './project-tree-data'

interface Props {
  repo: TreeRepo
  rename: (id: string, name: string) => Promise<void>
  close: () => void
}

export function RenameRepository({repo, rename, close}: Props) {
  const [name, setName] = useState(repo.name)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    dialog.current?.showModal()
    input.current?.select()
  }, [])

  async function save() {
    if (busy || !name.trim()) return
    setBusy(true)
    setError('')
    try {
      await rename(repo.id, name.trim())
      dialog.current?.close()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '未能保存仓库名称。')
      setBusy(false)
    }
  }

  return <div className="catalog-actions">
    <dialog ref={dialog} aria-labelledby="rename-repository" onClose={close} onCancel={event=>{if (busy) event.preventDefault()}}>
      <form onSubmit={event=>{event.preventDefault(); void save()}}>
        <Card>
          <CardHeader className="border-b">
            <CardTitle id="rename-repository" role="heading" aria-level={2}>重命名仓库</CardTitle>
          </CardHeader>
          <CardContent>
            <label className="catalog-field">显示名称
              <input ref={input} autoFocus value={name} maxLength={100} disabled={busy} onChange={event=>setName(event.target.value)}/>
            </label>
            {error && <p role="alert">{error}</p>}
          </CardContent>
          <CardFooter className="border-t gap-2">
            <Button type="button" variant="outline" className="flex-1" disabled={busy} onClick={()=>dialog.current?.close()}>取消</Button>
            <Button type="submit" className="flex-1" disabled={busy || !name.trim()}>{busy ? '保存中…' : '保存'}</Button>
          </CardFooter>
        </Card>
      </form>
    </dialog>
  </div>
}
