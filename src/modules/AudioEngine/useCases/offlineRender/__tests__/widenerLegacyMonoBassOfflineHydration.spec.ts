import { beforeEach, describe, expect, it } from 'vitest';

import { sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';

import { asBaseAudioContext, createMockAudioContext } from '../../../../../helpers/__tests__/audioContext.mock';
import { createWebAudioDevice } from '../../../repositories/deviceStrategy/WebAudioDeviceStrategy';
import { captureOfflineRenderProjectSource } from '../captureOfflineRenderProjectSource';

/**
 * A widener a saved project holds has no Steep Mono Bass key. The track store's projection fills it
 * as off, and the offline render reads the project through that same store
 * (`captureOfflineRenderProjectSource`), so an export builds the legacy graph the live engine builds
 * from the same record (ADR 0067): stage one a high-pass at the default 1 dB Q, stage two the exact
 * identity, a peaking filter at 0 dB.
 */

type StageLike = { type: string; Q: { value: number }; gain: { value: number } };

const STORED_PROJECT = {
    tracks: [
        {
            id: 'wide',
            name: 'Wide',
            kind: 'bus',
            devices: [
                {
                    id: 'widener-saved',
                    name: 'Widener',
                    type: 'builtin-stereo-widener',
                    bypassed: false,
                    parameterValues: { 'width-amount': 1.2, 'width-mid': 0, 'width-side': 0, 'width-mono-bass': 150 },
                },
                {
                    id: 'widener-new',
                    name: 'Widener',
                    type: 'builtin-stereo-widener',
                    bypassed: false,
                    parameterValues: { 'width-mono-bass-steep': 1, 'width-mono-bass': 150 },
                },
            ],
        },
    ],
    selectedTrackId: null,
};

beforeEach(() => {
    // The projection a project load runs, so the store holds what the stored record reads as.
    trackStore.set({ ...sanitizeTrackSnapshot(STORED_PROJECT), ghostClips: [] });
});

function offlineWidenerStages(deviceId: string): { first: StageLike; second: StageLike } {
    const device = captureOfflineRenderProjectSource()
        .tracks?.tracks.flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    if (!device) {
        throw new Error(`the captured project holds no ${deviceId}`);
    }
    const strategy = createWebAudioDevice(asBaseAudioContext(createMockAudioContext()), device);
    const nodes = strategy.node.namedNodes;
    return {
        first: nodes?.monoBassFilter as unknown as StageLike,
        second: nodes?.monoBassFilterSecondStage as unknown as StageLike,
    };
}

describe('the offline render builds a saved widener from its stored fill', () => {
    it('reads the saved widener as the legacy graph: stage one 1 dB Q, stage two peaking at 0 dB', () => {
        const { first, second } = offlineWidenerStages('widener-saved');

        expect(first.type).toBe('highpass');
        expect(first.Q.value).toBe(1);
        expect(second.type).toBe('peaking');
        expect(second.gain.value).toBe(0);
    });

    it('reads a widener that states the switch on as the steep graph', () => {
        const { first, second } = offlineWidenerStages('widener-new');

        expect(first.type).toBe('highpass');
        expect(second.type).toBe('highpass');
        expect(first.Q.value).toBeCloseTo(20 * Math.log10(Math.SQRT1_2), 12);
    });
});
