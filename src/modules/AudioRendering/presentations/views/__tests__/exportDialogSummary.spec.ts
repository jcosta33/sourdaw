import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type DeliverySettings } from '../../../models/DeliveryTarget';
import { describeExportFiles, describeExportPlace } from '../exportDialogSummary';

const { isNativeMock } = vi.hoisted(() => ({ isNativeMock: vi.fn(() => false) }));

vi.mock('#/modules/Project/useCases', () => ({
    isNativeProjectRuntimeAvailable: isNativeMock,
}));

const target = (changes: Partial<DeliverySettings>): { settings: DeliverySettings } => ({
    settings: {
        formats: ['wav'],
        sampleRate: 44_100,
        bitDepth: 24,
        channels: 2,
        mp3BitRate: 192,
        normalization: 'off',
        targetLufs: -23,
        ceilingDbTp: -1,
        ...changes,
    },
});

describe('describeExportFiles', () => {
    it.each([
        ['mixdown', [target({})], 'One WAV file', '24-bit, 44.1 kHz, stereo'],
        ['stems', [target({ channels: 1 })], 'One WAV per stem', '24-bit, 44.1 kHz, mono'],
        ['mixdown', [target({ formats: ['mp3'] })], 'One MP3 file', '192 kbps, 44.1 kHz, stereo'],
        ['mixdown', [target({ formats: ['opus'] })], 'One Opus file', '48 kHz, stereo'],
        [
            'mixdown',
            [target({ formats: ['wav', 'opus'] })],
            'WAV and Opus',
            '2 files, 24-bit, 44.1 kHz (Opus 48 kHz), stereo',
        ],
        [
            'mixdown',
            [target({ formats: ['flac'] }), target({ formats: ['mp3'] })],
            'MP3 and FLAC',
            '2 files, each with its own settings',
        ],
    ] as const)('names what a %s writes', (mode, targets, title, detail) => {
        expect(describeExportFiles({ mode, targets, sourceSampleRate: undefined })).toEqual({ title, detail });
    });

    it('leaves out a source rate that is not known', () => {
        const targets = [target({ sampleRate: 'source' })];

        expect(describeExportFiles({ mode: 'mixdown', targets, sourceSampleRate: undefined }).detail).toBe(
            '24-bit, stereo'
        );
    });
});

describe('describeExportPlace', () => {
    beforeEach(() => {
        isNativeMock.mockReturnValue(false);
    });

    it('asks for a name and place when one file is written', () => {
        const targets = [target({})];

        expect(describeExportPlace({ mode: 'mixdown', targets, browserExportUnavailable: false })).toEqual({
            title: 'Name and place',
            detail: 'Asked next',
        });
    });

    it('says a browser that cannot save cannot save, instead of promising to ask', () => {
        const targets = [target({})];

        expect(describeExportPlace({ mode: 'mixdown', targets, browserExportUnavailable: true })).toEqual({
            title: 'Cannot save',
            detail: 'Not in this browser',
        });
    });

    it('asks for one archive in the browser and a folder on the desktop when files are written together', () => {
        const browserExportUnavailable = false;

        expect(describeExportPlace({ mode: 'stems', targets: [target({})], browserExportUnavailable }).title).toBe(
            'One .zip'
        );

        isNativeMock.mockReturnValue(true);

        const targets = [target({ formats: ['wav', 'mp3'] })];
        expect(describeExportPlace({ mode: 'mixdown', targets, browserExportUnavailable }).title).toBe('Folder');
    });
});
