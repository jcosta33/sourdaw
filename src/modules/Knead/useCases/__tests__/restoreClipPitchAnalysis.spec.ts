import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type KneadPitchBlobSnapshot, type PitchContourSnapshot } from '../../events/kneadAppActions';
import { defaultKneadState, kneadStore, type KneadClipState } from '../../stores/kneadStore';
import { kneadClipOperations } from '../kneadClipOperations';
import { restoreClipPitchAnalysis } from '../restoreClipPitchAnalysis';

function contour(): PitchContourSnapshot {
    return {
        points: [{ time_ms: 0, frequency_hz: 220, confidence: 0.9, voiced: true }],
        sample_rate: 48000,
        hop_size: 256,
    };
}

function blobSnapshot(): KneadPitchBlobSnapshot {
    return {
        id: 'blob-1',
        startTime: 0.1,
        endTime: 0.5,
        pitchCenterCents: 6300,
        originalPitchCenterCents: 6000,
        pitchCurveCents: [],
        voicedConfidence: 0.9,
        driftPercent: 5,
        vibratoDepthPercent: 0,
        vibratoRateHz: 0,
        formantShiftCents: 0,
        gainDb: 0,
        muted: false,
    };
}

function seededClipState(): KneadClipState {
    return {
        clipId: 'clip-1',
        blobs: [],
        retuneSpeedMs: 25,
        toleranceCents: 25,
        toleranceTimeMs: 30,
        humanizePercent: 40,
        formantPreserve: true,
    };
}

const updateState = vi.fn<ReturnType<typeof kneadClipOperations.read>['updateState']>(() => true);
const updateAudio = vi.fn<ReturnType<typeof kneadClipOperations.read>['updateAudio']>(() => true);
const findWriteRefusal = vi.fn<ReturnType<typeof kneadClipOperations.read>['findWriteRefusal']>(() => null);
const captureRootIdentity = (): string => 'test-root';

describe('restoreClipPitchAnalysis', () => {
    beforeEach(() => {
        kneadClipOperations.configure({ updateAudio, updateState, findWriteRefusal, captureRootIdentity });
        updateState.mockClear();
        kneadStore.set({ ...defaultKneadState, clips: { 'clip-1': seededClipState() } });
    });

    it('restores blobs into the knead store', () => {
        restoreClipPitchAnalysis('clip-1', { blobs: [blobSnapshot()], contour: contour() });

        const storeState = kneadStore.value?.clips['clip-1'];
        expect(storeState?.blobs).toHaveLength(1);
        expect(storeState?.blobs[0]?.driftPercent).toBe(5);
        expect(kneadStore.value?.contours['clip-1']).toEqual(contour());
    });

    it('passes restored analysis as the declared ClipKneadState shape', () => {
        restoreClipPitchAnalysis('clip-1', { blobs: [blobSnapshot()], contour: contour() });
        expect(updateState).toHaveBeenCalledOnce();
        const [clipId, kneadState] = updateState.mock.calls[0]!;
        expect(clipId).toBe('clip-1');
        expect(Object.keys(kneadState).sort()).toEqual([
            'blobs',
            'formantPreserve',
            'humanizePercent',
            'retuneSpeedMs',
        ]);
        const firstBlob = kneadState.blobs[0]!;
        expect(Object.keys(firstBlob).sort()).toEqual([
            'endTime',
            'id',
            'originalPitchCenterCents',
            'pitchCenterCents',
            'pitchCurveCents',
            'startTime',
            'voicedConfidence',
        ]);
    });
});
