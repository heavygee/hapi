import { describe, expect, it } from 'vitest'
import type { AttachmentMetadata } from '@/api/types'
import { formatGrokbotUserMessage } from './grokbotPromptContent'

function attachment(path: string, mimeType: string): AttachmentMetadata {
    return { path, mimeType } as AttachmentMetadata
}

describe('formatGrokbotUserMessage', () => {
    it('returns bare text with no attachments', () => {
        expect(formatGrokbotUserMessage('hello', undefined)).toBe('hello')
        expect(formatGrokbotUserMessage('hello', [])).toBe('hello')
    })

    it('keeps every attachment — including images — as an @path reference', () => {
        // The bridge advertises promptCapabilities.image: false, so unlike
        // DSH there is no inline-image upgrade path to gate on.
        const attachments = [attachment('/uploads/a.png', 'image/png'), attachment('/uploads/b.txt', 'text/plain')]
        expect(formatGrokbotUserMessage('look at this', attachments))
            .toBe('@/uploads/a.png @/uploads/b.txt\n\nlook at this')
    })

    it('returns bare refs when there is no text', () => {
        expect(formatGrokbotUserMessage('', [attachment('/uploads/a.png', 'image/png')]))
            .toBe('@/uploads/a.png')
    })
})
