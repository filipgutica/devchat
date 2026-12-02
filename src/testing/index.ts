import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'

export { startBoardServer } from './board-server.ts'
// The state writer, the fold, and the delivery record builder, for clients that test against the
// app's own behavior (filip-stack's devchat tests).
export { createStateWriter, type StateWriter } from '../server/writer.ts'
export { foldState, isStateLabel, stateChange } from '../server/fold.ts'
export { deliveryRecord, deliveryLabelsSchema, envelopeLine, type DeliveryInput } from '../shared/delivery.ts'

export function createMemoryBoard() {
  const backend = local({ memory: true })
  return { handle: board({ backend }), close: () => backend.close() }
}
