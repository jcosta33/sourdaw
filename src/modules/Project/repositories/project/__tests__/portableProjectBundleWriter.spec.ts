import { describe, expect, it, vi } from 'vitest';

const beginEntry = vi.hoisted(() =>
    vi.fn(async () => {
        throw new Error('ZIP entry count exceeds 10000');
    })
);

vi.mock('#/infra/archive/createStreamingStoreZipWriter', () => ({
    createStreamingStoreZipWriter: vi.fn(() => ({
        beginEntry,
        write: vi.fn(async () => undefined),
        endEntry: vi.fn(async () => undefined),
        finish: vi.fn(async () => undefined),
    })),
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
    it('maps the ZIP entry-count limit to a project-file-too-large error', async () => {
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
        ).rejects.toBeInstanceOf(ProjectFileTooLargeError);

        expect(beginEntry).toHaveBeenCalledTimes(1);
    });
});
