import { act, cleanup } from '@testing-library/react';
import { expect, vi } from 'vitest';

import * as barrelApi from '#/modules/AudioEngine/useCases';
import { auditionOutputStore } from '#/modules/ControlRoom/stores';

import { preset, webAudio } from './previewAudioMocks';

export { preset, webAudio };

export function previewBuffer(): AudioBuffer {
    return webAudio.buffer();
}

export const engineApi = { ...barrelApi, audioEngine: barrelApi.createAudioEngine() };
export type Engine = typeof engineApi.audioEngine;
export const fixture: { engine: Engine | null } = { engine: engineApi.audioEngine };
export function resetPreviewAudioFixture() {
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
    const mockContext = webAudio.freshNodes();
    expect(engineApi.audioEngine.context).toBe(webAudio.ctx);
    expect(webAudio.constructions()).toBe(1);
    return mockContext;
}

export function cleanupPreviewAudioFixture() {
    act(() => cleanup());
    vi.restoreAllMocks();
}

export async function teardownPreviewAudioFixture() {
    await act(async () => {
        await engineApi.audioEngine.dispose();
    });
    expect(webAudio.ctx.close).toHaveBeenCalledTimes(1);
    fixture.engine = null;
    vi.unstubAllGlobals();
}
