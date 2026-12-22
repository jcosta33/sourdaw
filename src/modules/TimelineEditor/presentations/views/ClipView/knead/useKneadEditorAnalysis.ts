import { useEffect } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { type KneadClipState, type PitchContour } from '#/modules/Knead/stores';
import { analyzeClipPitch } from '#/modules/Knead/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

type UseKneadEditorAnalysisOptions = {
    hasKnead: boolean;
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    clipId: string;
    audioBufferId: string | undefined;
    fileId: string | undefined;
};

export const useKneadEditorAnalysis = ({
    hasKnead,
    kneadState,
    contour,
    clipId,
    audioBufferId,
    fileId,
}: UseKneadEditorAnalysisOptions): void => {
    const needsAnalysis = (!kneadState || kneadState.blobs.length === 0) && !contour;

    // Keyed on the need, never on the state object: a running analysis writes to
    // the store, and the new objects that hands back must not start another.
    useEffect(() => {
        if (hasKnead && needsAnalysis) {
            analyzeClipPitch(clipId)
                .then((outcome) => {
                    if (outcome.status === 'no-buffer') {
                        notifyUser(
                            'Pitch analysis skipped: this clip has no audio buffer. Record or import audio into the track first.',
                            'info'
                        );
                    }
                    return null;
                })
                .catch((error: unknown) => {
                    logger.error(error instanceof Error ? error : new Error(String(error)));
                    notifyUser('Pitch analysis failed. See logs for details.', 'error');
                    return null;
                });
        }
    }, [hasKnead, needsAnalysis, clipId, audioBufferId, fileId]);
};
