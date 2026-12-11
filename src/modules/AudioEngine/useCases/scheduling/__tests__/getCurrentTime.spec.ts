import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { getCurrentTime } from '../getCurrentTime';

const audioEngine = vi.hoisted(() => ({
    context: { currentTime: 12.5 } as AudioContext,
}));

describe('getCurrentTime', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        Object.assign(audioEngine, { context: { currentTime: 12.5 } });
    });

    it('should return the audio context currentTime', () => {
        expect(getCurrentTime()).toBe(12.5);
    });
});
