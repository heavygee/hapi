import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function museaiLoginReady(home: string = homedir()): boolean {
    return existsSync(join(home, '.config/muse-cli/cookies.txt'))
}

export function museaiLoginStatusMessage(ready: boolean): string | null {
    if (ready) return null
    return 'Muse.ai is not logged in on this machine. Run museai-acp login, then send the message again.'
}
