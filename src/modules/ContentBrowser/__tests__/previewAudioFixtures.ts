import './previewAudioMocks';
import { act, cleanup } from '@testing-library/react';
import { beforeEach, afterEach, afterAll, vi, expect } from 'vitest';
import * as barrelApi from '#/modules/AudioEngine/useCases';
import { auditionOutputStore } from '#/modules/ControlRoom/stores';
import { preset, webAudio } from './previewAudioMocks';

export function previewBuffer(): AudioBuffer {
    return webAudio.buffer();
}

export const engineApi = { ...barrelApi, audioEngine: barrelApi.createAudioEngine() };
type Engine = typeof engineApi.audioEngine;
export const fixture: { engine: Engine | null } = { engine: engineApi.audioEngine };
export let mockContext: ReturnType<typeof webAudio.freshNodes>;

export function setupPreviewAudioFixture() {
    beforeEach(() => {
        engineApi.registerAudioEngine(engineApi.audioEngine);
        vi.restoreAllMocks();
        auditionOutputStore.set('main');
        Object.assign(webAudio.ctx.destination, { maxChannelCount: 2 });
        engineApi.audioEngine.setCueNativeOwned(false);
        engineApi.audioEngine.refreshCueOutput();
        // Retire the actual ordinary/exclusive lifetime before fresh node evidence is installed.
        engineApi.audioEngine.resetGraph();
        engineApi.audioEngine.setAudioPreviewProgrammeSuppressed(false);
        vi.clearAllMocks();
        preset.render.mockReset();
        mockContext = webAudio.freshNodes();
        expect(engineApi.audioEngine.context).toBe(webAudio.ctx);
        expect(webAudio.constructions()).toBe(1);
    });

    afterEach(() => {
        act(() => cleanup());
        vi.restoreAllMocks();
    });

    afterAll(async () => {
        await act(async () => {
            await engineApi.audioEngine.dispose();
        });
        expect(webAudio.ctx.close).toHaveBeenCalledTimes(1);
        fixture.engine = null;
        vi.unstubAllGlobals();
    });
}
