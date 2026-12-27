import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { getToasterDeviceControls } from '../getToasterDeviceControls';

const findToasterControls = vi.fn();

const audioEngine = { findToasterControls } satisfies Partial<AudioEngine>;

describe('getToasterDeviceControls', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as AudioEngine);
        vi.clearAllMocks();
    });

    it('delegates to the engine lookup keyed by deviceId and returns its result', () => {
        const controls = { setParam: vi.fn(), setPadParam: vi.fn() };
        findToasterControls.mockReturnValue(controls);

        expect(getToasterDeviceControls('toast-1')).toBe(controls);
        expect(findToasterControls).toHaveBeenCalledWith('toast-1');
    });

    it('returns undefined when the engine has no matching loaded toaster device', () => {
        findToasterControls.mockReturnValue(undefined);

        expect(getToasterDeviceControls('missing')).toBeUndefined();
        expect(findToasterControls).toHaveBeenCalledWith('missing');
    });
});
