import { describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { playAudioPreviewTone } from '../playAudioPreviewTone';

import type { AudioPreviewIntent } from '../../models/AudioPreviewIntent';

function createIntent(): AudioPreviewIntent {
    return { signal: new AbortController().signal, isCurrent: () => true, release: vi.fn() };
}

describe('playAudioPreviewTone', () => {
    it('forwards frequency, duration and the admitting intent, and returns the engine playback', () => {
        const playback = { stop: vi.fn(), ready: Promise.resolve() };
        const enginePlay = vi.fn(() => playback);
        const intent = createIntent();

        const play = injectDependencies(playAudioPreviewTone, {
            audioEngine: { playAudioPreviewTone: enginePlay },
        });

        expect(play(440, 0.25, intent)).toBe(playback);
        expect(enginePlay).toHaveBeenCalledTimes(1);
        expect(enginePlay).toHaveBeenCalledWith(440, 0.25, intent);
    });

    it('returns null when the engine declines the tone', () => {
        const play = injectDependencies(playAudioPreviewTone, {
            audioEngine: { playAudioPreviewTone: vi.fn(() => null) },
        });

        expect(play(220, 1, createIntent())).toBeNull();
    });
});
