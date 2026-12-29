import type { AttachmentMetadata } from '@/api/types'

/**
 * Text form of a user turn. The bridge advertises
 * `promptCapabilities.image: false` (verified against grokbot-t3-bridge
 * 0.2.1), so every attachment — including images — keeps the `@path`
 * reference form rather than upgrading to an inline content block (DSH's
 * pattern). The model reads referenced files with its own tools.
 */
export function formatGrokbotUserMessage(
    text: string,
    attachments: AttachmentMetadata[] | undefined
): string {
    const refs = (attachments ?? [])
        .map((attachment) => `@${attachment.path}`)
        .join(' ')
    if (!refs) return text
    return text ? `${refs}\n\n${text}` : refs
}
