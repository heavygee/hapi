import { describe, expect, it } from 'vitest'
import { getBuiltinSlashCommands } from '@hapi/protocol/slashCommands'
import {
    MUSEAI_SLASH_COMMANDS,
    museaiSlashCommandsFromAdvertised,
    normalizeMuseaiSlashCommandName
} from './museaiSlashCommands'

describe('Muse slash catalog', () => {
    it('lists the adapter slash commands as HAPI builtins', () => {
        expect(getBuiltinSlashCommands('museai').map((command) => command.name)).toEqual(
            MUSEAI_SLASH_COMMANDS.map((command) => command.name)
        )
        expect(getBuiltinSlashCommands('museai').map((command) => command.name)).toEqual([
            'shells',
            'memory',
            'sessions',
            'mode',
            'status',
            'compact',
            'clear',
            'clear-pool',
            'help'
        ])
        expect(getBuiltinSlashCommands('museai').map((command) => command.name)).not.toContain('cost')
    })

    it('publishes advertised adapter commands and strips a leading slash', () => {
        expect(normalizeMuseaiSlashCommandName('/compact')).toBe('compact')
        expect(museaiSlashCommandsFromAdvertised([
            { name: '/status', description: 'Show mode' },
            { name: 'help' }
        ])).toEqual([
            { name: 'status', description: 'Show mode' },
            { name: 'help', description: undefined }
        ])
    })
})
