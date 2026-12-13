import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getWarpState } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';

import {
    closeWarpActionProject,
    openWarpActionProject,
    WARP_AUDIO_CLIP_ID,
} from '../../../../Arrangement/__tests__/warpActionProject';

beforeEach(openWarpActionProject);
afterEach(closeWarpActionProject);

describe('registered manual marker', () => {
    it('writes a user marker and records one undo entry', async () => {
        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId: WARP_AUDIO_CLIP_ID, localBeat: 2.5 } });
        expect(getWarpState(WARP_AUDIO_CLIP_ID).markers).toEqual([
            { id: expect.any(String), originalBeat: 2.5, warpedBeat: 2.5, origin: 'user', locked: false },
        ]);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });
    it('undo preserves earlier markers and redo reinstates the same marker', async () => {
        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId: WARP_AUDIO_CLIP_ID, localBeat: 1 } });
        const before = structuredClone(getWarpState(WARP_AUDIO_CLIP_ID));
        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId: WARP_AUDIO_CLIP_ID, localBeat: 2 } });
        const after = structuredClone(getWarpState(WARP_AUDIO_CLIP_ID));
        await undo();
        expect(getWarpState(WARP_AUDIO_CLIP_ID)).toEqual(before);
        await redo();
        expect(getWarpState(WARP_AUDIO_CLIP_ID)).toEqual(after);
    });
});
