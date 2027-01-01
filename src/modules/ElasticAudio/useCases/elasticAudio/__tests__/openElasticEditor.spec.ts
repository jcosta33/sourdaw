import { beforeEach, describe, expect, it } from 'vitest';

import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';

import { defaultElasticAudioState, elasticAudioStore } from '../../../stores/elasticAudio';
import { openElasticEditor } from '../openElasticEditor';

describe('openElasticEditor', () => {
    beforeEach(() => {
        elasticAudioStore.set({ ...defaultElasticAudioState });
    });

    it('sets openClipId to the supplied clipId', () => {
        openElasticEditor('clip-123');
        expect(elasticAudioStore.value?.openClipId).toBe('clip-123');
    });

    it('resets selectedMarkerIds', () => {
        elasticAudioStore.set({
            ...defaultElasticAudioState,
            selectedMarkerIds: ['a', 'b'],
        });
        openElasticEditor('clip-1');
        expect(elasticAudioStore.value?.selectedMarkerIds).toEqual([]);
    });

    it('preserves the tool, redetectingClipId, and user preference when switching clips', () => {
        preferencesStore.trySet({ ...defaultPreferences, elasticTransientSensitivity: 0.8 });
        elasticAudioStore.set({
            ...defaultElasticAudioState,
            tool: 'add-marker',
            redetectingClipId: 'clip-1',
        });
        openElasticEditor('clip-2');
        const state = elasticAudioStore.value;
        expect(state?.tool).toBe('add-marker');
        expect(state?.redetectingClipId).toBe('clip-1');
        expect(preferencesStore.value?.elasticTransientSensitivity).toBe(0.8);
    });
});
