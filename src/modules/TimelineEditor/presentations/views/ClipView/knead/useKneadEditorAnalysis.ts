import { useEffect, useState } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { type KneadClipState, kneadStore, type PitchContour } from '#/modules/Knead/stores';
import { analyzeClipPitch } from '#/modules/Knead/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

export type KneadAnalysisStatus = 'idle' | 'running' | 'failed' | 'no-buffer';

export type UseKneadEditorAnalysisResult = {
    analysisStatus: KneadAnalysisStatus;
    retryAnalysis: () => void;
};

type UseKneadEditorAnalysisOptions = {
    hasKnead: boolean;
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    clipId: string;
    audioBufferId: string | undefined;
    fileId: string | undefined;
};

type SettledAnalysis = {
    requestKey: string;
    status: 'failed' | 'no-buffer';
};

export const useKneadEditorAnalysis = ({
    hasKnead,
    kneadState,
    contour,
    clipId,
    audioBufferId,
    fileId,
}: UseKneadEditorAnalysisOptions): UseKneadEditorAnalysisResult => {
    const needsAnalysis = (!kneadState || kneadState.blobs.length === 0) && !contour;
    const [retryAttempt, setRetryAttempt] = useState(0);
    const requestKey = `${clipId}\0${audioBufferId ?? ''}\0${fileId ?? ''}\0${retryAttempt}`;
    const [settled, setSettled] = useState<SettledAnalysis | null>(null);

    // Keyed on the need, never on the state object: a running analysis writes to
    // the store, and the new objects that hands back must not start another.
    useEffect(() => {
        if (!hasKnead || !needsAnalysis) {
            return undefined;
        }
        let cancelled = false;
        analyzeClipPitch(clipId)
            .then((outcome) => {
                if (cancelled) {
                    return null;
                }
                if (outcome.status === 'no-buffer') {
                    notifyUser(
                        'Pitch analysis skipped: this clip has no audio buffer. Record or import audio into the track first.',
                        'info'
                    );
                    setSettled({ requestKey, status: 'no-buffer' });
                    return null;
                }
                const storeState = kneadStore.value;
                const hasResult =
                    Boolean(storeState?.contours[clipId]) || (storeState?.clips[clipId]?.blobs.length ?? 0) > 0;
                if (!hasResult) {
                    setSettled({ requestKey, status: 'failed' });
                }
                return null;
            })
            .catch((error: unknown) => {
                if (cancelled) {
                    return null;
                }
                logger.error(error instanceof Error ? error : new Error(String(error)));
                notifyUser('Pitch analysis failed. See logs for details.', 'error');
                setSettled({ requestKey, status: 'failed' });
                return null;
            });
        return () => {
            cancelled = true;
        };
    }, [hasKnead, needsAnalysis, clipId, audioBufferId, fileId, retryAttempt, requestKey]);

    let analysisStatus: KneadAnalysisStatus = 'running';
    if (!hasKnead || !needsAnalysis) {
        analysisStatus = 'idle';
    } else if (settled !== null && settled.requestKey === requestKey) {
        analysisStatus = settled.status;
    }

    const retryAnalysis = (): void => {
        setRetryAttempt((current) => current + 1);
    };

    return { analysisStatus, retryAnalysis };
};
