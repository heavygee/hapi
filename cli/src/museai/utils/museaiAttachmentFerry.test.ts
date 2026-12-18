import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const authState = vi.hoisted(() => ({
    withinUploadDir: true,
    authorized: true
}))

vi.mock('@/modules/common/handlers/uploads', () => ({
    isPathWithinUploadDir: () => authState.withinUploadDir,
    isAuthorizedUploadFile: () => authState.authorized
}))

import { ferryMuseaiAttachments, museaiAttachmentsFor } from './museaiAttachmentFerry'

describe('museaiAttachmentsFor', () => {
    it('keeps every attached file so a Muse turn can deliver it', () => {
        expect(museaiAttachmentsFor([
            {
                id: 'a',
                filename: 'shot.png',
                path: '/uploads/shot.png',
                mimeType: 'image/png',
                size: 12
            },
            {
                id: 'b',
                filename: 'notes.txt',
                path: '/uploads/notes.txt',
                mimeType: 'text/plain',
                size: 4
            }
        ])).toEqual([
            { path: '/uploads/shot.png', mimeType: 'image/png', filename: 'shot.png' },
            { path: '/uploads/notes.txt', mimeType: 'text/plain', filename: 'notes.txt' }
        ])
        expect(museaiAttachmentsFor(undefined)).toEqual([])
    })
})

describe('ferryMuseaiAttachments', () => {
    let uploadDir: string
    let sessionPath: string

    beforeEach(async () => {
        authState.withinUploadDir = true
        authState.authorized = true
        uploadDir = await mkdtemp(join(tmpdir(), 'museai-upload-'))
        sessionPath = await mkdtemp(join(tmpdir(), 'museai-session-'))
    })

    afterEach(async () => {
        await rm(uploadDir, { recursive: true, force: true })
        await rm(sessionPath, { recursive: true, force: true })
    })

    it('imports cloud_muse attachments and reports the workspace paths', async () => {
        const shot = join(uploadDir, 'shot.png')
        await writeFile(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
        const imported: Array<{ source?: string; dest: string }> = []

        const delivered = await ferryMuseaiAttachments({
            attachments: [{ path: shot, mimeType: 'image/png', filename: 'shot.png' }],
            sessionId: 'session-1',
            operatingMode: 'cloud_muse',
            sessionPath,
            importPath: async (input) => {
                imported.push({ source: input.source, dest: input.dest })
                return { dest: input.dest, written: [] }
            },
            at: new Date('2026-12-10T21:02:00Z')
        })

        expect(imported).toHaveLength(1)
        expect(imported[0]?.dest).toBe('workspace/handoffs/inbound/hapi-attachments/2026-12-10-2102-operator-attachment')
        expect(delivered).toEqual([
            {
                name: 'shot.png',
                deliveredPath: 'workspace/handoffs/inbound/hapi-attachments/2026-12-10-2102-operator-attachment/shot.png'
            }
        ])
    })

    it('copies local_coding attachments into the session directory', async () => {
        const notes = join(uploadDir, 'notes.txt')
        await writeFile(notes, 'hello')

        const delivered = await ferryMuseaiAttachments({
            attachments: [{ path: notes, mimeType: 'text/plain', filename: 'notes.txt' }],
            sessionId: 'session-1',
            operatingMode: 'local_coding',
            sessionPath,
            at: new Date('2026-12-10T21:02:00Z')
        })

        expect(delivered).toHaveLength(1)
        expect(delivered[0]?.deliveredPath.startsWith(join(sessionPath, '.hapi-ferry', 'inbound-attachments'))).toBe(true)
        expect(await readFile(delivered[0]!.deliveredPath, 'utf8')).toBe('hello')
    })

    it('skips an attachment outside the session upload directory', async () => {
        authState.withinUploadDir = false
        const notices: string[] = []
        const delivered = await ferryMuseaiAttachments({
            attachments: [{ path: '/elsewhere/shot.png', mimeType: 'image/png', filename: 'shot.png' }],
            sessionId: 'session-1',
            operatingMode: 'cloud_muse',
            sessionPath,
            onNotice: (message) => notices.push(message),
            importPath: async () => ({ dest: 'unused' })
        })
        expect(delivered).toEqual([])
        expect(notices[0]).toContain('shot.png')
    })
})
