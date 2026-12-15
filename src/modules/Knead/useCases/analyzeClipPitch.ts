import { analyzePitchForClip } from '#/modules/AudioEngine/useCases';

import { kneadStore } from '../stores/kneadStore';

import { analysisLifecycle } from './analysisLifecycle';
import { ingestDspAnalysis } from './dspAnalysis';
import { kneadClipOperations } from './kneadClipOperations';
import { findPitchEditClip } from './pitch/findPitchEditClip';

type AnalyzeOutcome = Awaited<ReturnType<typeof analyzePitchForClip>>;

function getNewestActiveProgress(): number | null {
    let newestRunId = -1;
    let newestProgress: number | null = null;

    for (const [runId, entry] of analysisLifecycle.activeProgress) {
        if (!entry.isCurrent()) {
            analysisLifecycle.activeProgress.delete(runId);
            continue;
        }
        if (runId > newestRunId) {
            newestRunId = runId;
            newestProgress = entry.progress;
        }
    }

    return newestProgress;
}

function publishAnalysisState(): void {
    const state = kneadStore.value;
    if (!state) {
        return;
    }

    const activeProgress = getNewestActiveProgress();
    kneadStore.set({
        ...state,
        isAnalyzing: activeProgress !== null,
        analysisProgress: activeProgress ?? analysisLifecycle.latestStartedRunProgress,
    });
}

/**
 * Knead-side orchestrator for offline pitch analysis.
 *
 * Owns the editor's analysis state and turns each current AudioEngine contour
 * into the raw trace and editable NoteBlobs needed by the editor.
 */
export async function analyzeClipPitch(clipId: string): Promise<AnalyzeOutcome> {
    const operations = kneadClipOperations.read('analyzeClipPitch');
    const root = operations.captureRootIdentity();
    const epoch = analysisLifecycle.epoch;
    const source = findPitchEditClip(clipId);
    function ownsState(): boolean {
        return epoch === analysisLifecycle.epoch && operations.captureRootIdentity() === root;
    }
    function isCurrent(): boolean {
        const current = findPitchEditClip(clipId);
        return (
            ownsState() &&
            current?.fileId === source?.fileId &&
            current?.audioBufferId === source?.audioBufferId &&
            (current === null) === (source === null)
        );
    }
    const runId = ++analysisLifecycle.nextRunId;
    analysisLifecycle.latestByClip.set(clipId, runId);

    let didAnalyze = false;

    try {
        const outcome = await analyzePitchForClip({
            clipId,
            onStart: () => {
                if (!isCurrent()) {
                    return;
                }
                analysisLifecycle.latestStartedRunId = runId;
                analysisLifecycle.latestStartedRunProgress = 0;
                analysisLifecycle.activeProgress.set(runId, { progress: 0, isCurrent });
                publishAnalysisState();
            },
            onProgress: (progress) => {
                if (!analysisLifecycle.activeProgress.has(runId) || !isCurrent()) {
                    return;
                }

                analysisLifecycle.activeProgress.set(runId, { progress, isCurrent });
                publishAnalysisState();
            },
        });

        if (outcome.status === 'analyzed') {
            didAnalyze = true;

            if (isCurrent() && analysisLifecycle.latestByClip.get(clipId) === runId) {
                const contourState = kneadStore.value;
                if (contourState) {
                    kneadStore.set({
                        ...contourState,
                        contours: {
                            ...contourState.contours,
                            [clipId]: outcome.contour,
                        },
                    });
                }

                ingestDspAnalysis(
                    clipId,
                    outcome.contour.points.map((point) => ({
                        time: point.time_ms / 1000,
                        f0: point.voiced ? point.frequency_hz : null,
                        periodicity: point.confidence,
                    }))
                );
            }
        }

        return outcome;
    } finally {
        if (analysisLifecycle.latestByClip.get(clipId) === runId) {
            analysisLifecycle.latestByClip.delete(clipId);
        }

        if (analysisLifecycle.activeProgress.has(runId)) {
            analysisLifecycle.activeProgress.delete(runId);
            if (ownsState()) {
                if (runId === analysisLifecycle.latestStartedRunId) {
                    analysisLifecycle.latestStartedRunProgress = didAnalyze && isCurrent() ? 1 : 0;
                }
                publishAnalysisState();
            }
        }
    }
}
