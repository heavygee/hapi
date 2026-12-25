/**
 * Layer B ExecStart / systemd-scope resolve (#360 round 3).
 * Run: cd hub && bun test src/upgrade/hubLayerBResolve.test.ts
 */
import { describe, expect, it } from 'bun:test'
import {
    resolveDefaultHubInstallBin,
    resolveDefaultLayerBHubUnit,
    resolveLayerBSystemdScope,
    layerBSystemctlArgv,
} from './hubLayerBRuntime'

describe('resolveLayerBSystemdScope', () => {
    it('honors HAPI_LAYER_B_SYSTEMCTL=system without probing', () => {
        expect(resolveLayerBSystemdScope(
            { HAPI_LAYER_B_SYSTEMCTL: 'system' },
            { probe: () => { throw new Error('should not probe') } },
        )).toBe('system')
    })

    it('auto-picks system when the system unit is loaded (fleet)', () => {
        expect(resolveLayerBSystemdScope(
            {},
            {
                probe: (argv) => (argv.includes('--user') ? 'not-found' : 'loaded'),
            },
        )).toBe('system')
    })

    it('auto-picks user when only --user unit is loaded (pet)', () => {
        expect(resolveLayerBSystemdScope(
            {},
            {
                probe: (argv) => (argv.includes('--user') ? 'loaded' : 'not-found'),
            },
        )).toBe('user')
    })

    it('layerBSystemctlArgv matches scope', () => {
        expect(layerBSystemctlArgv('system')).toEqual(['systemctl'])
        expect(layerBSystemctlArgv('user')).toEqual(['systemctl', '--user'])
    })
})

describe('resolveDefaultHubInstallBin', () => {
    it('prefers HAPI_HUB_BIN over systemctl /opt fallback', () => {
        expect(resolveDefaultHubInstallBin(
            { HAPI_HUB_BIN: '/custom/hapi' },
            {
                readExecStart: () => '/opt/hapi/hapi',
                exists: () => true,
            },
        )).toBe('/custom/hapi')
    })

    it('uses systemctl ExecStart for fleet /opt/hapi (no HAPI_HUB_BIN)', () => {
        expect(resolveDefaultHubInstallBin(
            {},
            {
                scope: 'system',
                readExecStart: () => '/opt/hapi/hapi',
                exists: () => false,
            },
        )).toBe('/opt/hapi/hapi')
    })

    it('falls back to /opt/hapi/hapi when unit probe empty but file exists', () => {
        expect(resolveDefaultHubInstallBin(
            {},
            {
                scope: 'system',
                readExecStart: () => null,
                exists: (p) => p === '/opt/hapi/hapi',
            },
        )).toBe('/opt/hapi/hapi')
    })

    it('does not treat bash ExecStart as the install binary; uses soup WorkingDirectory', () => {
        expect(resolveDefaultHubInstallBin(
            {},
            {
                scope: 'system',
                hubUnit: 'hapi-hub-oos.service',
                readExecStart: () => '/bin/bash',
                readWorkingDirectory: () => '/home/x/coding/hapi/driver/hub',
                exists: () => true,
            },
        )).toBe('/home/x/coding/hapi/driver/hub')
    })

    it('does not fall through to /opt/hapi/hapi when ExecStart is bash', () => {
        expect(resolveDefaultHubInstallBin(
            {},
            {
                scope: 'system',
                hubUnit: 'hapi-hub-oos.service',
                readExecStart: () => '/bin/bash',
                readWorkingDirectory: () => null,
                exists: (p) => p === '/opt/hapi/hapi' || p === '/bin/bash',
            },
        )).not.toBe('/opt/hapi/hapi')
    })
})

describe('resolveDefaultLayerBHubUnit', () => {
    it('honors HAPI_LAYER_B_HUB_UNIT without probing', () => {
        expect(resolveDefaultLayerBHubUnit(
            { HAPI_LAYER_B_HUB_UNIT: 'custom-hub.service' },
            { probe: () => { throw new Error('should not probe') } },
        )).toBe('custom-hub.service')
    })

    it('prefers a loaded hapi-hub-oos.service over default hapi-hub.service', () => {
        expect(resolveDefaultLayerBHubUnit(
            {},
            {
                probe: (_argv, unit) => (unit === 'hapi-hub-oos.service' ? 'loaded' : 'not-found'),
            },
        )).toBe('hapi-hub-oos.service')
    })

    it('keeps hapi-hub.service when the soup unit is not loaded', () => {
        expect(resolveDefaultLayerBHubUnit(
            {},
            {
                probe: (_argv, unit) => (unit === 'hapi-hub.service' ? 'loaded' : 'not-found'),
            },
        )).toBe('hapi-hub.service')
    })
})
