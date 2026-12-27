import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { cancelTrackAutomationRamps } from '../cancelTrackAutomationRamps';

const audioEngine = vi.hoisted(() => ({ cancelTrackAutomationRamps: vi.fn() }));

describe('cancelTrackAutomationRamps', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        vi.clearAllMocks();
    });

    it('delegates to the engine so pending gain/pan ramps are cancelled on stop', () => {
        cancelTrackAutomationRamps();

        expect(audioEngine.cancelTrackAutomationRamps).toHaveBeenCalledTimes(1);
    });
});
