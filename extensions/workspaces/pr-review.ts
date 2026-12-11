import type { ConversationId } from '@earendil-works/pi-durable'
import { parseConversationId } from '../../lib/ids.shared.ts'

const prReviewPrefix = 'pr-review:'
export const prReviewKey = (conversationId: ConversationId) => `${prReviewPrefix}${conversationId}`
export const prReviewConversation = (key: string): ConversationId | undefined => {
  if (!key.startsWith(prReviewPrefix)) return undefined
  const number = Number(key.slice(prReviewPrefix.length))
  return Number.isSafeInteger(number) && number >= 1 ? parseConversationId(number) : undefined
}
