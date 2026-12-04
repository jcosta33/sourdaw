import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { audioEngine } from '../../../repositories/createWebAudioEngine';
import { setControlRoomMonitoring } from '../setControlRoomMonitoring';

vi.mock('../../../repositories/createWebAudioEngine', () => ({
    audioEngine: { setControlRoomMonitoring: vi.fn() },
}));

describe('setControlRoomMonitoring', () => {
    beforeEach(() => {
        fillAudioEngineToken();
    });

    it('hands the monitoring to the app engine’s listening path unchanged', () => {
        setControlRoomMonitoring({ monoActive: true, dimGain: 0.25 });

        expect(audioEngine.setControlRoomMonitoring).toHaveBeenCalledExactlyOnceWith({
            monoActive: true,
            dimGain: 0.25,
        });
    });
});
