import { describe, expect, it, vi } from 'vitest';

const beginEntry = vi.hoisted(() =>
    vi.fn<() => Promise<void>>(async () => {
        throw new Error('ZIP entry count exceeds 10000');
    })
);
const createStreamingStoreZipWriterMock = vi.hoisted(() =>
    vi.fn(() => ({
        beginEntry,
        write: vi.fn(async () => undefined),
        endEntry: vi.fn(async () => undefined),
        finish: vi.fn(async () => undefined),
    }))
);

vi.mock('#/infra/archive/createStreamingStoreZipWriter', () => ({
    createStreamingStoreZipWriter: createStreamingStoreZipWriterMock,
}));

import { deriveDeterministicProjectId, type ProjectData } from '../../../models/ProjectData';
import { ProjectFileTooLargeError } from '../../../models/ProjectFileTooLargeError';
import { writePortableProjectBundle } from '../portableProjectBundleWriter';

function createEmptySnapshot(projectId: string): ProjectData {
    return {
        version: 2,
        meta: {
            projectId,
            name: 'Empty',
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

describe('writePortableProjectBundle size limits', () => {
    it('maps the ZIP entry-count limit to a project-file-too-large error with entry-count-limit reason', async () => {
        beginEntry.mockRejectedValueOnce(new Error('ZIP entry count exceeds 10000'));
        const projectId = deriveDeterministicProjectId('bundle-entry-count');

        await expect(
            writePortableProjectBundle({
                projectId,
                snapshot: createEmptySnapshot(projectId),
                audioBuffers: {},
                missingBufferIds: [],
                originalMedia: new Map(),
                unavailableOriginals: [],
                rootDocumentBytes: null,
                sink: () => undefined,
            })
        ).rejects.toMatchObject({
            name: 'ProjectFileTooLargeError',
            reason: 'entry-count-limit',
        });

        expect(beginEntry).toHaveBeenCalledTimes(1);
    });

    it('lifts streaming ZIP writer limits to Number.MAX_SAFE_INTEGER by default', async () => {
        createStreamingStoreZipWriterMock.mockClear();
        beginEntry.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
        const projectId = deriveDeterministicProjectId('bundle-unbounded-zip64');

        await writePortableProjectBundle({
            projectId,
            snapshot: createEmptySnapshot(projectId),
            audioBuffers: {},
            missingBufferIds: [],
            originalMedia: new Map(),
            unavailableOriginals: [],
            rootDocumentBytes: null,
            sink: () => undefined,
        });

        expect(createStreamingStoreZipWriterMock).toHaveBeenCalledWith(
            expect.objectContaining({
                maxArchiveBytes: Number.MAX_SAFE_INTEGER,
                maxEntryBytes: Number.MAX_SAFE_INTEGER,
            })
        );
    });

    it('maps a >4 GiB single-recording WAV limit to single-recording-wav-limit with 0xffffffff limitBytes', async () => {
        const projectId = deriveDeterministicProjectId('bundle-wav-limit');
        let caught: unknown;
        try {
            await writePortableProjectBundle({
                projectId,
                snapshot: createEmptySnapshot(projectId),
                audioBuffers: {
                    hugeTake: {
                        sampleRate: 48_000,
                        numberOfChannels: 1,
                        length: 1_100_000_000,
                        readChannelSlice: () => new Float32Array(0),
                    },
                },
                missingBufferIds: [],
                originalMedia: new Map(),
                unavailableOriginals: [],
                rootDocumentBytes: null,
                sink: () => undefined,
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(ProjectFileTooLargeError);
        expect(caught).toMatchObject({
            reason: 'single-recording-wav-limit',
            limitBytes: 0xffffffff,
        });
    });
});
