import { beforeEach, describe, expect, it } from 'vitest';

import { setWarpState, warpStateStore } from '#/modules/Arrangement/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';

import { defaultElasticAudioState, elasticAudioStore } from '../../../stores/elasticAudio';
import { openElasticEditor } from '../openElasticEditor';

describe('openElasticEditor', () => {
    beforeEach(() => {
        elasticAudioStore.set({ ...defaultElasticAudioState });
        warpStateStore.set({ states: {} });
    });

    it('sets openClipId to the supplied clipId', () => {
        openElasticEditor('clip-123');
        expect(elasticAudioStore.value?.openClipId).toBe('clip-123');
    });

    it('resets detected flag and selectedMarkerIds', () => {
        elasticAudioStore.set({
            ...defaultElasticAudioState,
            detected: true,
            selectedMarkerIds: ['a', 'b'],
        });
        openElasticEditor('clip-1');
        const state = elasticAudioStore.value;
        expect(state?.detected).toBe(false);
        expect(state?.selectedMarkerIds).toEqual([]);
    });

    it.each([
        ['transient-auto', true],
        ['user', false],
    ] as const)('reports a clip holding %s markers as detected: %s', (origin, detected) => {
        setWarpState('clip-1', {
            enabled: true,
            markers: [{ id: 'marker', originalBeat: 1, warpedBeat: 1, origin }],
            stretchMode: 'repitch',
            originalTempo: 120,
        });

        openElasticEditor('clip-1');

        expect(elasticAudioStore.value?.detected).toBe(detected);
    });

    it('reports a clip as detected when an automatic marker follows a user marker', () => {
        setWarpState('clip-1', {
            enabled: true,
            markers: [
                { id: 'user', originalBeat: 1, warpedBeat: 1, origin: 'user' },
                { id: 'auto', originalBeat: 2, warpedBeat: 2, origin: 'transient-auto' },
            ],
            stretchMode: 'repitch',
            originalTempo: 120,
        });

        openElasticEditor('clip-1');

        expect(elasticAudioStore.value?.detected).toBe(true);
    });

    it('preserves the tool and the user preference when switching clips', () => {
        preferencesStore.trySet({ ...defaultPreferences, elasticTransientSensitivity: 0.8 });
        elasticAudioStore.set({
            ...defaultElasticAudioState,
            tool: 'add-marker',
        });
        openElasticEditor('clip-1');
        const state = elasticAudioStore.value;
        expect(state?.tool).toBe('add-marker');
        expect(preferencesStore.value?.elasticTransientSensitivity).toBe(0.8);
    });
});
