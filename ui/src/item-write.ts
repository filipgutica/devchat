import { newRid, type Draft } from './api.ts'
import { attemptWrite, readComposer, stamp, updateComposer, useComposerState, type PendingWrite } from './composer-store.ts'

/** A form or item action keeps the request ID until its write is settled. */
export function useItemWrite(key: string) {
  const { pending, status } = useComposerState(key)
  async function save(draft?: Draft) {
    const current = readComposer(key)
    if (current.status.status === 'busy') return null
    const write: PendingWrite | null = current.pending ?? (draft
      ? { body: { ...draft, rid: newRid() }, text: '', revision: 0 }
      : null)
    if (!write) return null
    updateComposer(key, () => ({ pending: write }))
    const saved = await attemptWrite(key, write, () => ({ status: { status: 'saved', stamp: stamp() } }))
    return saved ? write.body : null
  }
  return { busy: status.status === 'busy', pending, status, save, clearError: () => updateComposer(key, () => ({ status: { status: 'idle' } })) }
}
