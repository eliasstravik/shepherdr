import type { Snapshot } from '@shared/types.ts'

/** Whether the page shows the chat an agent's artifact came from: then it opens by itself, else a notice says it
 *  (#1767: it opened over the task the person was working in). No chat known: as if it did. */
export function showsChat(ui: { at: string; task: string | null; max: string | null; settings: unknown }, chat: string | undefined, snap: Pick<Snapshot, 'places'> | null): boolean {
  if (!chat) return true
  if (chat.endsWith('/worker')) return [ui.task, ui.max].includes(chat.slice(0, -7))
  return !ui.task && !ui.max && !ui.settings && ui.at === snap?.places.find((p) => p.chat === chat)?.id
}
