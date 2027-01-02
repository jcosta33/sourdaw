import { describe, expect, it, vi } from 'vitest';

const readRandomAccessZipSpy = vi.hoisted(() => vi.fn());

vi.mock('#/infra/archive/readRandomAccessZip', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/archive/readRandomAccessZip')>();
    readRandomAccessZipSpy.mockImplementation((...args: Parameters<typeof actual.readRandomAccessZip>) =>
        actual.readRandomAccessZip(...args)
    );
    return {
        ...actual,
        readRandomAccessZip: readRandomAccessZipSpy,
    };
});

import { type RandomAccessZipSource } from '#/infra/archive/readRandomAccessZip';

import { deriveDeterministicProjectId, type ProjectData } from '../../../models/ProjectData';
import { readPortableProjectBundle } from '../portableProjectBundleReader';
import { writePortableProjectBundle } from '../portableProjectBundleWriter';

function createEmptySnapshot(projectId: string): ProjectData {
    return {
        version: 2,
        meta: {
            projectId,
            name: 'Reader Test',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        transport: {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 16,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.5,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 0,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 1,
            masterGain: 1,
        },
        arrangement: { tracks: [] },
        automation: { lanes: [] },
        mixer: { master: { gain: 1, pan: 0 }, buses: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        markers: [],
        history: { checkpoints: [] },
    };
}

describe('readPortableProjectBundle ZIP64 limits', () => {
    it('passes Number.MAX_SAFE_INTEGER archive and entry limits to readRandomAccessZip', async () => {
        readRandomAccessZipSpy.mockClear();
        const projectId = deriveDeterministicProjectId('bundle-reader-limits');
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        await writePortableProjectBundle({
            projectId,
            snapshot: createEmptySnapshot(projectId),
            audioBuffers: {},
            missingBufferIds: [],
            originalMedia: new Map(),
            unavailableOriginals: [],
            rootDocumentBytes: null,
            sink: (chunk) => {
                chunks.push(chunk);
            },
        });

        const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        const archive = new Uint8Array(new ArrayBuffer(total));
        let offset = 0;
        for (const chunk of chunks) {
            archive.set(chunk, offset);
            offset += chunk.byteLength;
        }
        const source: RandomAccessZipSource = {
            size: archive.byteLength,
            slice: async (start, end) => archive.slice(start, end),
        };

        const result = await readPortableProjectBundle(source, {
            createAudioBuffer: () => {
                throw new Error('Unexpected audio buffer allocation');
            },
            validateSnapshot: (raw) => ({
                data: raw as ProjectData,
                expectedBufferIds: [],
                expectedOriginalHashes: [],
            }),
        });

        expect(result.manifest.projectId).toBe(projectId);
        expect(readRandomAccessZipSpy).toHaveBeenCalledWith(source, {
            checkContinue: expect.any(Function),
            maxArchiveBytes: Number.MAX_SAFE_INTEGER,
            maxEntryBytes: Number.MAX_SAFE_INTEGER,
        });
    });
});
