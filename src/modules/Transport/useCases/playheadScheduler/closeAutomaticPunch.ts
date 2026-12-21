import { logger } from '#/infra/logger/appLogger';
import { stopAudioRecording } from '#/modules/AudioEngine/useCases';

import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { finalizeAutomaticRecording } from '../transportControls/finalizeAutomaticRecording';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { schedulerSession, type AutomaticPunchCapture } from './schedulerSession';

export async function closeAutomaticPunch(punch: AutomaticPunchCapture, isCurrent: () => boolean): Promise<void> {
    const bound = punch.read();
    if (bound.status !== 'bounded') {
        throw new Error('Ready automatic punch has no owned ending');
    }
    const settlement = Promise.withResolvers<void>();
    try {
        recordingLifecycle.trackClosing(settlement.promise);
        // Finalization must precede the flush, whose terminal commits the take.
        finalizeAutomaticRecording(punch.outBeat, bound.ending);
        await Promise.resolve(stopAudioRecording()).catch((error: unknown) => {
            logger.error(new Error('Punch-out audio recording failed to stop', { cause: error }));
        });
        if (!isCurrent()) {
            return;
        }
        schedulerSession.punchRecordingActive = false;
        punch.dispose();
        schedulerSession.automaticPunch = null;
        updateTransportState({ isRecording: false });
    } finally {
        settlement.resolve();
    }
}
