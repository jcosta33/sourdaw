import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { setPanLawValue } from '#/modules/AudioEngine/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { DEFAULT_PAN_LAW_DB, type PanLawDb } from '#/utils/audioLevelLaw';
import { FREEZE_BAKE_VERSION } from '#/utils/frozenBufferTail';

import { type Track } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { createTrack } from '../../createTrack';
import { digestFreezePrintInput } from '../digestFreezePrintInput';
import { initStalenessDetection } from '../initStalenessDetection';
import { readLiveFreezePrintInput } from '../readLiveFreezePrintInput';

const TARGET_ID = 'track-target';

function freezeTracks(tracks: Track[]): void {
    trackStore.set({ tracks, selectedTrackId: null });
    const input = readLiveFreezePrintInput(TARGET_ID);
    if (!input) {
        throw new Error('Missing target freeze print input');
    }
    const hash = digestFreezePrintInput(input);
    trackStore.set({
        tracks: tracks.map((track) => {
            if (track.id !== TARGET_ID) {
                return track;
            }
            return {
                ...track,
                freezeState: {
                    status: 'frozen',
                    sourceContentHash: hash,
                    renderSettings: {
                        sampleRate: 44_100,
                        bitDepth: 32,
                        channelCount: 2,
                        tailLengthSeconds: 0,
                        bakeVersion: FREEZE_BAKE_VERSION,
                    },
                },
            };
        }),
        selectedTrackId: null,
    });
}

function readTargetStatus(): string | undefined {
    return trackStore.value?.tracks.find((track) => track.id === TARGET_ID)?.freezeState.status;
}

function applyProjectPanLaw(panLawDb: PanLawDb): void {
    setPanLawValue(panLawDb);
    projectStore.set({ ...structuredClone(defaultProjectStoreState), panLawDb });
}

describe('initStalenessDetection pan law changes', () => {
    let stop = () => {};

    beforeEach(() => {
        fillAudioEngineToken();
        applyProjectPanLaw(DEFAULT_PAN_LAW_DB);
    });

    afterEach(() => {
        stop();
        applyProjectPanLaw(DEFAULT_PAN_LAW_DB);
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it('keeps a single-track freeze frozen when project panLawDb changes', () => {
        const target = createTrack({ id: TARGET_ID, name: 'Target', kind: 'audio' });
        freezeTracks([target]);
        stop = initStalenessDetection();

        applyProjectPanLaw(-6);

        expect(readTargetStatus()).toBe('frozen');
    });

    it('marks a frozen track with an upstream routed contributor stale when panLawDb changes', () => {
        const target = createTrack({ id: TARGET_ID, name: 'Target', kind: 'audio' });
        const feeder = { ...createTrack({ id: 'track-feeder', name: 'Feeder', kind: 'audio' }), outputId: TARGET_ID };
        freezeTracks([feeder, target]);
        stop = initStalenessDetection();

        applyProjectPanLaw(-6);

        expect(readTargetStatus()).toBe('stale');
    });

    it('stops re-evaluating panLawDb changes after unsubscribe', () => {
        const target = createTrack({ id: TARGET_ID, name: 'Target', kind: 'audio' });
        const feeder = { ...createTrack({ id: 'track-feeder', name: 'Feeder', kind: 'audio' }), outputId: TARGET_ID };
        freezeTracks([feeder, target]);
        stop = initStalenessDetection();
        stop();
        stop = () => {};

        applyProjectPanLaw(0);

        expect(readTargetStatus()).toBe('frozen');
    });
});
