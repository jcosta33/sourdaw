import { beforeEach, describe, expect, it, type Mock } from 'vitest';

import { sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';

import { asBaseAudioContext, createMockAudioContext } from '../../../../../helpers/__tests__/audioContext.mock';
import { createWebAudioDevice } from '../../../repositories/deviceStrategy/WebAudioDeviceStrategy';
import { captureOfflineRenderProjectSource } from '../captureOfflineRenderProjectSource';

/**
 * A widener a saved project holds has no Steep Mono Bass key. The track store's projection fills it
 * as off, and the offline render reads the project through that same store
 * (`captureOfflineRenderProjectSource`), so an export selects the legacy path the live engine selects
 * from the same record (ADR 0067): the single high-pass at the default 1 dB Q sounds, the steep pair
 * is silent, and the selection is set outright (ADR 0069), so the print holds no crossfade from the
 * steep path.
 */

type SwitchGainLike = { gain: { value: number; linearRampToValueAtTime: Mock } };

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

function offlineWidenerSwitch(deviceId: string): { steep: SwitchGainLike; legacy: SwitchGainLike } {
    const device = captureOfflineRenderProjectSource()
        .tracks?.tracks.flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    if (!device) {
        throw new Error(`the captured project holds no ${deviceId}`);
    }
    const strategy = createWebAudioDevice(asBaseAudioContext(createMockAudioContext()), device);
    const nodes = strategy.node.namedNodes;
    return {
        steep: nodes?.monoBassSteepGain as unknown as SwitchGainLike,
        legacy: nodes?.monoBassLegacyGain as unknown as SwitchGainLike,
    };
}

describe('the offline render builds a saved widener from its stored fill', () => {
    it('selects the legacy path for the saved widener, outright and without a ramp', () => {
        const { steep, legacy } = offlineWidenerSwitch('widener-saved');

        expect([steep.gain.value, legacy.gain.value]).toEqual([0, 1]);
        expect(steep.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
        expect(legacy.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
    });

    it('selects the steep path for a widener that states the switch on', () => {
        const { steep, legacy } = offlineWidenerSwitch('widener-new');

        expect([steep.gain.value, legacy.gain.value]).toEqual([1, 0]);
        expect(steep.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
    });
});
