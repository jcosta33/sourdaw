import { describe, expect, it } from 'vitest';

import { assertSignalAllowed } from '../listening/runner/appProcessTree.ts';
import { readDefaultDevice, readDefaultDeviceAsync, setDefaultOutput } from '../listening/runner/audioDevices.ts';
import { descendsFrom, underTest } from '../listening/runner/hostInterlock.ts';
import { launchApp } from '../listening/runner/launchApp.ts';
import { acquireLock, LIVE_CAPTURE_LOCK } from '../listening/runner/lockFile.ts';
import { snapshotLocations } from '../listening/runner/registryVerification.ts';

// Each case calls a real default with no double injected: it must refuse before touching the host.
describe('the host interlock under Vitest', () => {
    it('knows it is running under Vitest', () => {
        expect(underTest()).toBe(true);
    });

    it('refuses to read or switch the default audio device', async () => {
        expect(() => readDefaultDevice('output')).toThrow('refused under Vitest');
        expect(() => setDefaultOutput('BlackHole 2ch')).toThrow('refused under Vitest');
        await expect(readDefaultDeviceAsync('output')).rejects.toThrow('refused under Vitest');
    });

    it('refuses the host-wide live-capture lock', () => {
        expect(() => acquireLock(LIVE_CAPTURE_LOCK, 'interlock-spec')).toThrow('refused under Vitest');
    });

    it('refuses to walk real locations through the real filesystem', () => {
        expect(() => snapshotLocations(['/Volumes/Development/does-not-matter'])).toThrow('refused under Vitest');
    });

    it('refuses to launch the app', async () => {
        await expect(launchApp('/lane', '/scope', '/tmp', () => undefined)).rejects.toThrow('refused under Vitest');
    });

    it('refuses to signal a process the test did not start, before any signal is sent', () => {
        const row = (pid: number, ppid: number) => ({ pid, ppid, pgid: pid, zombie: false });
        const host = () => [row(process.pid, 1), row(500, 1), row(501, process.pid)];

        expect(() => {
            assertSignalAllowed(500, host);
        }).toThrow('refused under Vitest');
        expect(() => {
            assertSignalAllowed(501, host);
        }).not.toThrow();
        expect(() => {
            assertSignalAllowed(999, host);
        }).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    });
});

describe('descendsFrom', () => {
    const rows = [
        { pid: 10, ppid: 1 },
        { pid: 20, ppid: 10 },
        { pid: 30, ppid: 20 },
        { pid: 40, ppid: 1 },
    ];

    it('follows parent ids up to the ancestor', () => {
        expect(descendsFrom(rows, 30, 10)).toBe(true);
        expect(descendsFrom(rows, 10, 10)).toBe(true);
    });

    it('rejects unrelated, unlisted and cyclic chains', () => {
        expect(descendsFrom(rows, 40, 10)).toBe(false);
        expect(descendsFrom(rows, 99, 10)).toBe(false);
        expect(
            descendsFrom(
                [
                    { pid: 5, ppid: 6 },
                    { pid: 6, ppid: 5 },
                ],
                5,
                10
            )
        ).toBe(false);
    });
});
