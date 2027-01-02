// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    cleanupWavReplacementDirectory,
    inFlightDirectoryEntries,
    settledDirectoryEntries,
} from '../../tests/e2e/helpers/wavReplacementCleanup';

const DESTINATION = 'replacement.wav';

afterEach(() => {
    vi.restoreAllMocks();
});

describe('inFlightDirectoryEntries', () => {
    it('returns [destination] when destination and its staging crswap file exist regardless of order', () => {
        expect(inFlightDirectoryEntries([`${DESTINATION}.crswap`, DESTINATION], DESTINATION)).toEqual([DESTINATION]);
        expect(inFlightDirectoryEntries([DESTINATION, `${DESTINATION}.crswap`], DESTINATION)).toEqual([DESTINATION]);
    });

    it('retains unexpected sibling files and unrelated crswap files so extra-file assertions fail', () => {
        const entries = [DESTINATION, `${DESTINATION}.crswap`, 'Sourdaw_Mixdown_1.wav', 'other.wav.crswap'];
        const snapshot = [...entries];

        expect(inFlightDirectoryEntries(entries, DESTINATION)).toEqual([
            'Sourdaw_Mixdown_1.wav',
            'other.wav.crswap',
            DESTINATION,
        ]);
        expect(entries).toEqual(snapshot);
    });

    it('returns [] when destination is missing and only its staging crswap file exists', () => {
        expect(inFlightDirectoryEntries([`${DESTINATION}.crswap`], DESTINATION)).toEqual([]);
    });
});

describe('settledDirectoryEntries', () => {
    it('keeps a leaked crswap file visible so post-close and post-abort assertions fail', () => {
        const entries = [`${DESTINATION}.crswap`, DESTINATION];
        const snapshot = [...entries];

        expect(settledDirectoryEntries(entries)).toEqual([DESTINATION, `${DESTINATION}.crswap`]);
        expect(entries).toEqual(snapshot);
    });

    it('returns [destination] when only destination exists', () => {
        expect(settledDirectoryEntries([DESTINATION])).toEqual([DESTINATION]);
    });
});

describe('cleanupWavReplacementDirectory', () => {
    it('removes the directory without releasing writables and ignores NotFoundError on pass', async () => {
        const releaseOpenWritables = vi.fn(() => Promise.resolve());
        const removeDirectory = vi.fn(() => Promise.reject(new DOMException('missing', 'NotFoundError')));

        await cleanupWavReplacementDirectory({
            testPassed: true,
            releaseOpenWritables,
            removeDirectory,
        });

        expect(releaseOpenWritables).not.toHaveBeenCalled();
        expect(removeDirectory).toHaveBeenCalledTimes(1);
    });

    it('rethrows NoModificationAllowedError on pass so a leaked writable fails the test', async () => {
        const releaseOpenWritables = vi.fn(() => Promise.resolve());
        const removeDirectory = vi.fn(() => Promise.reject(new DOMException('locked', 'NoModificationAllowedError')));

        await expect(
            cleanupWavReplacementDirectory({
                testPassed: true,
                releaseOpenWritables,
                removeDirectory,
            })
        ).rejects.toThrow('locked');

        expect(releaseOpenWritables).not.toHaveBeenCalled();
        expect(removeDirectory).toHaveBeenCalledTimes(1);
    });

    it('releases open writables before removing the directory when testPassed is false', async () => {
        const order: string[] = [];
        let locked = true;
        const releaseOpenWritables = vi.fn(() => {
            order.push('release');
            locked = false;
            return Promise.resolve();
        });
        const removeDirectory = vi.fn(() => {
            order.push('remove');
            if (locked) {
                return Promise.reject(new DOMException('locked', 'NoModificationAllowedError'));
            }
            return Promise.resolve();
        });

        await cleanupWavReplacementDirectory({
            testPassed: false,
            releaseOpenWritables,
            removeDirectory,
        });

        expect(order).toEqual(['release', 'remove']);
        expect(locked).toBe(false);
        expect(releaseOpenWritables).toHaveBeenCalledTimes(1);
        expect(removeDirectory).toHaveBeenCalledTimes(1);
    });

    it('swallows cleanup rejections when testPassed is false so the outer failure is never masked', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const releaseOpenWritables = vi.fn(() => Promise.reject(new Error('page crashed during release')));
        const removeDirectory = vi.fn(() => Promise.reject(new DOMException('locked', 'NoModificationAllowedError')));

        await expect(
            cleanupWavReplacementDirectory({
                testPassed: false,
                releaseOpenWritables,
                removeDirectory,
            })
        ).resolves.toBeUndefined();

        expect(releaseOpenWritables).toHaveBeenCalledTimes(1);
        expect(removeDirectory).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledTimes(2);
    });
});
