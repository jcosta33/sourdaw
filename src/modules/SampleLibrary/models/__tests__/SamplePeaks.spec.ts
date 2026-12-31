import { describe, expect, it } from 'vitest';

import { isTooLargeForPeaks } from '../SamplePeaks';

const MEBIBYTE = 1024 * 1024;

describe('isTooLargeForPeaks', () => {
    it('allows uncompressed files up to 32 MiB and compressed ones up to 8 MiB', () => {
        for (const ext of ['wav', 'wave', 'aiff', 'aif']) {
            expect(isTooLargeForPeaks(ext, 32 * MEBIBYTE)).toBe(false);
            expect(isTooLargeForPeaks(ext, 32 * MEBIBYTE + 1)).toBe(true);
        }
        for (const ext of ['mp3', 'ogg', 'flac', 'aac', 'm4a', 'webm', 'opus']) {
            expect(isTooLargeForPeaks(ext, 8 * MEBIBYTE)).toBe(false);
            expect(isTooLargeForPeaks(ext, 8 * MEBIBYTE + 1)).toBe(true);
        }
    });
});
