import { vi } from 'vitest';

import { getSynthParamsFromDevices } from '#/modules/Synth/useCases';

import { heldSynthVoicesByTrack, type HeldSynthVoice } from '../useCases/scheduling/heldSynthVoiceState';

/**
 * Parks a built-in synth voice that never reports it is done, so only forgetting it stops the windows
 * that follow from advancing it. Returns that advance.
 */
export function holdSynthVoice() {
    const advance = vi.fn<HeldSynthVoice['advance']>(() => false);
    const params = getSynthParamsFromDevices([]);
    heldSynthVoicesByTrack.set('held-track', [
        { deviceId: 'synth-1', params, lastRead: new Map(), laneParams: new Set(), advance },
    ]);
    return advance;
}
