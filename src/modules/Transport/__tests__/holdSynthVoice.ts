import { vi } from 'vitest';

import { heldSynthVoicesByTrack, type HeldSynthVoice } from '../useCases/scheduling/heldSynthVoiceState';

/**
 * Parks a built-in synth voice that never reports it is done, so only forgetting it stops the windows
 * that follow from advancing it. Returns that advance.
 */
export function holdSynthVoice() {
    const advance = vi.fn<HeldSynthVoice['advance']>(() => false);
    // The settings only feed the value reader, which this advance never calls.
    const params = {} as HeldSynthVoice['params'];
    heldSynthVoicesByTrack.set('held-track', [{ deviceId: 'synth-1', params, advance }]);
    return advance;
}
