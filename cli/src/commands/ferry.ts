import chalk from 'chalk'
import { resolve } from 'node:path'
import {
    defaultInboundPath,
    deliverFerryBundle,
    exportMusePath,
    ferryNeedsConfirmation,
    importMusePath,
    listMusePath,
    spaceSourcePath
} from '@/museai/ferry/artifactFerry'
import type { CommandDefinition } from './types'

function flag(args: string[], name: string): string | undefined {
    const index = args.indexOf(name)
    if (index < 0) return undefined
    return args[index + 1]
}

function hasFlag(args: string[], name: string): boolean {
    return args.includes(name)
}

function showHelp(): void {
    console.log(`
${chalk.bold('hapi ferry')} - Move files between a Muse workspace and a HAPI session machine

${chalk.bold('Usage:')}
  hapi ferry list --path workspace/ts-spaces/<slug>
  hapi ferry export --space <slug> --dest <dir> [--include-screenshots] [--yes]
  hapi ferry export --path <muse-path> --dest <dir> [--yes]
  hapi ferry deliver --source <dir> --dest <dir> [--host <ssh-alias>] [--yes]
  hapi ferry import --source <path> [--dest <muse-path>] [--goal <slug>] [--project <slug>] [--sender <name>] [--topic <name>] [--yes]

Nothing moves until an agent or the operator asks. Default mode lists the files
and requires --yes. YOLO and safe-yolo may pass --permission-mode to proceed.
Delivered copies stay until an agent or the operator deletes them.
`)
}

export const ferryCommand: CommandDefinition = {
    name: 'ferry',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        const [action, ...rest] = commandArgs
        if (!action || action === '--help' || action === '-h' || hasFlag(commandArgs, '--help')) {
            showHelp()
            return
        }

        const permissionMode = flag(rest, '--permission-mode')
        const confirmed = hasFlag(rest, '--yes') || !ferryNeedsConfirmation(permissionMode)
        const includeScreenshots = hasFlag(rest, '--include-screenshots')

        if (action === 'list') {
            const path = flag(rest, '--path')
            if (!path) throw new Error('hapi ferry list requires --path')
            console.log(JSON.stringify(await listMusePath(path), null, 2))
            return
        }

        if (action === 'export') {
            const space = flag(rest, '--space')
            const path = flag(rest, '--path') ?? (space ? spaceSourcePath(space) : undefined)
            const dest = flag(rest, '--dest')
            if (!path || !dest) throw new Error('hapi ferry export requires --path or --space, and --dest')
            if (!confirmed) {
                const listing = await listMusePath(path)
                console.log(JSON.stringify({
                    needsConfirmation: true,
                    action: 'export',
                    path,
                    dest: resolve(dest),
                    listing
                }, null, 2))
                process.exitCode = 2
                return
            }
            const result = await exportMusePath({ path, dest, includeScreenshots })
            console.log(JSON.stringify(result, null, 2))
            return
        }

        if (action === 'deliver') {
            const source = flag(rest, '--source')
            const dest = flag(rest, '--dest')
            if (!source || !dest) throw new Error('hapi ferry deliver requires --source and --dest')
            if (!confirmed) {
                console.log(JSON.stringify({
                    needsConfirmation: true,
                    action: 'deliver',
                    source: resolve(source),
                    dest,
                    host: flag(rest, '--host') ?? null
                }, null, 2))
                process.exitCode = 2
                return
            }
            console.log(JSON.stringify(await deliverFerryBundle({
                source,
                dest,
                host: flag(rest, '--host')
            }), null, 2))
            return
        }

        if (action === 'import') {
            const source = flag(rest, '--source')
            if (!source) throw new Error('hapi ferry import requires --source')
            const dest = flag(rest, '--dest') ?? defaultInboundPath({
                goalSlug: flag(rest, '--goal'),
                projectSlug: flag(rest, '--project'),
                sender: flag(rest, '--sender') ?? 'agent',
                topic: flag(rest, '--topic') ?? 'handoff'
            })
            if (!confirmed) {
                console.log(JSON.stringify({
                    needsConfirmation: true,
                    action: 'import',
                    source: resolve(source),
                    dest
                }, null, 2))
                process.exitCode = 2
                return
            }
            console.log(JSON.stringify(await importMusePath({ source, dest }), null, 2))
            return
        }

        showHelp()
        throw new Error(`Unknown ferry action: ${action}`)
    }
}
