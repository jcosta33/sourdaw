import { logger } from '#/infra/logger/appLogger';
import { runAllEffects } from '#/utils/runEffects';

import { loopSlotAudio } from './loopSlotAudio';

export function stopLoopSlotAudio(slotId: string, releaseBuffer = false): void {
    const owner = loopSlotAudio.get(slotId);
    if (!owner) {
        return;
    }
    if (releaseBuffer || owner.kind === 'capture') {
        // Withdraw ownership before a pending capture or playback can settle.
        loopSlotAudio.delete(slotId);
    }
    try {
        if (owner.kind === 'capture') {
            owner.dispose();
            return;
        }
        const playback = owner.playing;
        const overdub = owner.overdub;
        owner.playing = null;
        delete owner.overdub;
        if (releaseBuffer) {
            delete owner.preOverdub;
        }
        runAllEffects([
            () => overdub?.dispose(),
            () => playback?.stop(),
            () => {
                if (releaseBuffer) {
                    owner.cacheHold.release();
                }
            },
        ]);
    } catch (error) {
        logger.error(new Error('Loop Station audio cleanup failed', { cause: error }));
    }
}
