import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getWarpState, setWarpState } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, undo } from '#/modules/Command/useCases';
import { defaultElasticAudioState, elasticAudioStore } from '#/modules/ElasticAudio/stores';

import {
    closeWarpActionProject,
    openWarpActionProject,
    WARP_AUDIO_CLIP_ID,
} from '../../../../Arrangement/__tests__/warpActionProject';

const clipId = WARP_AUDIO_CLIP_ID;
beforeEach(() => {
    openWarpActionProject();
    elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: clipId });
});
afterEach(() => {
    elasticAudioStore.set(defaultElasticAudioState);
    closeWarpActionProject();
});

describe('registered marker lock', () => {
    it('is a no-op when the marker is missing', async () => {
        await executeAppAction({ type: 'elasticToggleMarkerLock', payload: { markerId: 'missing' } });
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });
    it('toggles only the target clip marker and undo restores it', async () => {
        const before = {
            ...getWarpState(clipId),
            markers: [
                { id: 'm-1', originalBeat: 1, warpedBeat: 1, locked: false },
                { id: 'm-2', originalBeat: 2, warpedBeat: 2, locked: true },
            ],
        };
        setWarpState(clipId, before);
        setWarpState('other-clip', before);
        await executeAppAction({ type: 'elasticToggleMarkerLock', payload: { markerId: 'm-1' } });
        expect(getWarpState(clipId).markers.map((row) => row.locked)).toEqual([true, true]);
        expect(getWarpState('other-clip')).toEqual(before);
        await undo();
        expect(getWarpState(clipId)).toEqual(before);
        expect(getWarpState('other-clip')).toEqual(before);
        await executeAppAction({ type: 'elasticToggleMarkerLock', payload: { markerId: 'm-2' } });
        expect(getWarpState(clipId).markers.map((row) => row.locked)).toEqual([false, false]);
    });
});
