import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction } from '#/modules/Command/useCases';

import { defaultElasticAudioState, elasticAudioStore } from '../../stores/elasticAudio';
import { getElasticAudioHandlers } from '../../useCases/getElasticAudioHandlers';

describe('elastic editor actions', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        clearUndoHistory();
        elasticAudioStore.set({ ...defaultElasticAudioState });
        registerHandlerMap(getElasticAudioHandlers());
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        elasticAudioStore.set({ ...defaultElasticAudioState });
    });

    it('opens, changes tools and closes the editor through public actions', async () => {
        await executeAppAction({ type: 'openElasticEditor', payload: { clipId: 'clip-1' } });
        expect(elasticAudioStore.value).toMatchObject({ openClipId: 'clip-1', selectedMarkerIds: [] });

        await executeAppAction({ type: 'elasticSetTool', payload: { tool: 'add-marker' } });
        expect(elasticAudioStore.value?.tool).toBe('add-marker');

        await executeAppAction({ type: 'closeElasticEditor' });
        expect(elasticAudioStore.value).toMatchObject({ openClipId: null, selectedMarkerIds: [] });
    });
});
