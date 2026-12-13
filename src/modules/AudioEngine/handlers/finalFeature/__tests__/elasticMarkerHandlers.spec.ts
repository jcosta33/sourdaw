import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getWarpState, setWarpState } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { defaultElasticAudioState, elasticAudioStore } from '#/modules/ElasticAudio/stores';

import {
    closeWarpActionProject,
    openWarpActionProject,
    WARP_AUDIO_CLIP_ID,
} from '../../../../Arrangement/__tests__/warpActionProject';

const clipId = WARP_AUDIO_CLIP_ID;
const marker = { id: 'm-1', originalBeat: 1, warpedBeat: 1, locked: false };
beforeEach(() => {
    openWarpActionProject();
    elasticAudioStore.set(defaultElasticAudioState);
});
afterEach(() => {
    elasticAudioStore.set(defaultElasticAudioState);
    closeWarpActionProject();
});

describe('Elastic marker registered handlers', () => {
    it('removes the marker from the open clip only', async () => {
        const state = { ...getWarpState(clipId), markers: [marker] };
        setWarpState(clipId, state);
        setWarpState('other-clip', state);
        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: clipId });
        await executeAppAction({ type: 'elasticRemoveMarker', payload: { markerId: marker.id } });
        expect(getWarpState(clipId).markers).toEqual([]);
        expect(getWarpState('other-clip')).toEqual(state);
    });
    it('toggles the marker on the open clip only', async () => {
        const state = { ...getWarpState(clipId), markers: [marker] };
        setWarpState(clipId, state);
        setWarpState('other-clip', state);
        elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: clipId });
        await executeAppAction({ type: 'elasticToggleMarkerLock', payload: { markerId: marker.id } });
        expect(getWarpState(clipId).markers[0]?.locked).toBe(true);
        expect(getWarpState('other-clip')).toEqual(state);
    });
    it('does nothing without an open clip', async () => {
        await executeAppAction({ type: 'elasticRemoveMarker', payload: { markerId: marker.id } });
        await executeAppAction({ type: 'elasticToggleMarkerLock', payload: { markerId: marker.id } });
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });
});
