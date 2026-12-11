import { describe, it, expect, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { getAudioTime } from '../getAudioTime';

const engine_context = { value: null as BaseAudioContext | null };

const audioEngine = {
    get context() {
        return engine_context.value;
    },
};

describe('getAudioTime', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as AudioEngine);
        engine_context.value = { currentTime: 1.5 } as BaseAudioContext;
    });

    it('should return the audio context currentTime when available', () => {
        expect(getAudioTime()).toBe(1.5);
    });

    it('should return zero when context is missing', () => {
        engine_context.value = null;
        expect(getAudioTime()).toBe(0);
    });
});
