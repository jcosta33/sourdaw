import { describe, it, expect, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { getAudioSampleRate } from '../getAudioSampleRate';

const engine_context = { value: null as AudioContext | null };

const audioEngine = {
    get context() {
        return engine_context.value;
    },
};

describe('getAudioSampleRate', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as AudioEngine);
        engine_context.value = { sampleRate: 48_000 } as AudioContext;
    });

    it('should return the context sample rate when available', () => {
        expect(getAudioSampleRate()).toBe(48_000);
    });

    it('should fall back to 44100 when context is missing', () => {
        engine_context.value = null;
        expect(getAudioSampleRate()).toBe(44_100);
    });
});
