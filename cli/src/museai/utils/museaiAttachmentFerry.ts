import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { AttachmentMetadata } from '@/api/types'
import { MAX_UPLOAD_BYTES } from '@/modules/common/attachmentLimits'
import { readBoundedAttachmentFile } from '@/modules/common/attachmentFile'
import {
    isAuthorizedUploadFile,
    isPathWithinUploadDir,
    type UploadFileIdentity
} from '@/modules/common/handlers/uploads'
import { importMusePath } from '../ferry/artifactFerry'
import type { MuseaiImageAttachment } from '../types'

export type MuseaiDeliveredAttachment = {
    name: string
    deliveredPath: string
}

export function museaiAttachmentsFor(
    attachments: AttachmentMetadata[] | undefined
): MuseaiImageAttachment[] {
    return (attachments ?? []).map((attachment) => ({
        path: attachment.path,
        mimeType: attachment.mimeType,
        ...(attachment.filename ? { filename: attachment.filename } : {})
    }))
}

function safeAttachmentName(attachment: MuseaiImageAttachment, used: Set<string>): string {
    const raw = basename(attachment.filename?.trim() || attachment.path).replace(/[^A-Za-z0-9._-]+/g, '-')
    const base = raw && raw !== '.' && raw !== '..' ? raw : 'attachment'
    let name = base
    let index = 2
    while (used.has(name)) {
        name = `${index}-${base}`
        index += 1
    }
    used.add(name)
    return name
}

function stamp(at: Date): string {
    const iso = at.toISOString()
    return `${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}`
}

export async function ferryMuseaiAttachments(input: {
    attachments: MuseaiImageAttachment[]
    sessionId: string | undefined
    operatingMode: string
    sessionPath: string
    at?: Date
    onNotice?: (message: string) => void
    importPath?: (input: { source?: string; dest: string }) => Promise<{ dest?: unknown }>
}): Promise<MuseaiDeliveredAttachment[]> {
    if (input.attachments.length === 0) return []

    const used = new Set<string>()
    const files: Array<{ name: string; data: Buffer }> = []
    for (const attachment of input.attachments) {
        const name = safeAttachmentName(attachment, used)
        try {
            if (!isPathWithinUploadDir(attachment.path, input.sessionId)) {
                throw new Error('invalid upload path')
            }
            const data = await readBoundedAttachmentFile(
                attachment.path,
                MAX_UPLOAD_BYTES,
                (identity: UploadFileIdentity) => isAuthorizedUploadFile(attachment.path, input.sessionId, identity)
            )
            files.push({ name, data })
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            input.onNotice?.(`Could not deliver attachment ${attachment.filename ?? name}: ${detail}`)
        }
    }
    if (files.length === 0) return []

    const folder = `${stamp(input.at ?? new Date())}-operator-attachment`
    if (input.operatingMode === 'local_coding') {
        const dest = join(input.sessionPath, '.hapi-ferry', 'inbound-attachments', folder)
        await mkdir(dest, { recursive: true })
        const delivered: MuseaiDeliveredAttachment[] = []
        for (const file of files) {
            const deliveredPath = join(dest, file.name)
            await writeFile(deliveredPath, file.data)
            delivered.push({ name: file.name, deliveredPath })
        }
        return delivered
    }

    const staging = await mkdtemp(join(tmpdir(), 'hapi-museai-attach-'))
    try {
        for (const file of files) {
            await writeFile(join(staging, file.name), file.data)
        }
        const dest = `workspace/handoffs/inbound/hapi-attachments/${folder}`
        const importPath = input.importPath ?? importMusePath
        const result = await importPath({ source: staging, dest })
        const landed = typeof result.dest === 'string' && result.dest.trim() ? result.dest : dest
        return files.map((file) => ({
            name: file.name,
            deliveredPath: `${landed.replace(/\/+$/, '')}/${file.name}`
        }))
    } finally {
        await rm(staging, { recursive: true, force: true })
    }
}

export function formatMuseaiDeliveredAttachments(
    text: string,
    delivered: MuseaiDeliveredAttachment[]
): string {
    if (delivered.length === 0) return text
    const lines = delivered.map((item) => item.deliveredPath).join('\n')
    const note = `Attached files are available at:\n${lines}`
    return text ? `${note}\n\n${text}` : note
}
