import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { setControlRoomMonitoring } from '../setControlRoomMonitoring';

const audioEngine = vi.hoisted(() => ({ setControlRoomMonitoring: vi.fn() }));

describe('setControlRoomMonitoring', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
    });

    it('hands the monitoring to the app engine’s listening path unchanged', () => {
        setControlRoomMonitoring({ monoActive: true, dimGain: 0.25 });

        expect(audioEngine.setControlRoomMonitoring).toHaveBeenCalledExactlyOnceWith({
            monoActive: true,
            dimGain: 0.25,
        });
    });
});
