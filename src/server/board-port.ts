import type { Board, PostOptions } from '@vercel/board'
import { channels } from '../shared/layout.ts'

type Post = Pick<PostOptions, 'text' | 'labels'> & { id: string }
type MessagePageQuery = { after?: string; limit?: number }
type ThreadsQuery = NonNullable<Parameters<Board['threads']>[0]>
type ChannelsQuery = NonNullable<Parameters<Board['channels']>[0]>
type ChannelThreadsQuery = Pick<ThreadsQuery, 'label' | 'text' | 'before' | 'limit'>
  & Required<Pick<ThreadsQuery, 'channel'>>

export function createBoardPort(handle: Board) {
  return {
    post: (channel: string, input: Post) => handle.post(channel, input),
    reply: (rootId: string, input: Post) => handle.reply(rootId, input),
    readChannel: (channel: string, query?: MessagePageQuery) => handle.channel(channel).messages(query),
    listChannels: (query: ChannelsQuery) => handle.channels(query),
    readThread: handle.thread,
    getPost: handle.posted,
    threads: (query: ChannelThreadsQuery) => handle.threads(query),
    setLabels: handle.label,
    listSchedules: handle.schedules,
    cancelSchedule: handle.cancelSchedule,
    createGrants: handle.createGrants,
    revokeGrant: handle.revokeGrant,
  }
}

export type BoardPort = ReturnType<typeof createBoardPort>

/** Disarm native Board schedules, which would otherwise post straight into the inbox. */
export async function cancelInboxSchedules(port: BoardPort, onCancel?: () => void) {
  for (const schedule of await port.listSchedules({ channel: channels.inbox, all: true })) {
    if (schedule.state === 'pending' && (await port.cancelSchedule(schedule.id)).canceled) onCancel?.()
  }
}
