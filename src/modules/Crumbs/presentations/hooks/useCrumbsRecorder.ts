import { logger } from '#/infra/logger/appLogger';
import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { crumbsRecordingStore, type CrumbsRecordingPhase } from '../../stores/crumbsRecordingStore';
import { armCrumbsRecording } from '../../useCases/recording/armCrumbsRecording';
import { stopCrumbsRecording } from '../../useCases/recording/stopCrumbsRecording';

type CrumbsRecorder = {
    phase: CrumbsRecordingPhase;
    failure: string | null;
    arm: () => void;
    stop: () => void;
};

/** The native recorder as the panel reads and drives it; a take lands on the pad at `padIndex`. */
export function useCrumbsRecorder(deviceId: string, padIndex: number): CrumbsRecorder {
    const recording = useStoreSelector(crumbsRecordingStore, (instances) => instances?.[deviceId]);

    return {
        phase: recording?.phase ?? 'idle',
        failure: recording?.failure ?? null,
        arm: () => {
            armCrumbsRecording(deviceId, 0.01, padIndex, 60).catch((error: unknown) => {
                logger.warn('Failed to arm crumbs recording:', error);
            });
        },
        stop: () => {
            stopCrumbsRecording(deviceId).catch((error: unknown) => {
                logger.warn('Failed to stop crumbs recording:', error);
            });
        },
    };
}
