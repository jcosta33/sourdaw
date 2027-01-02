import { isCurrentMixAnalysisRun } from '../stores/mixAnalysisRunRegistry';
import { mixAnalysisStore } from '../stores/mixAnalysisStore';

type CompleteMixAnalysisMeasurementRange = {
    startBeat: number;
    endBeat: number;
    durationSeconds: number;
    truncated: boolean;
};

type CompleteMixAnalysisInput = {
    token: number;
    result: {
        timestamp: number;
        status:
            | { availability: 'measured'; provenance: 'offline-render'; range: CompleteMixAnalysisMeasurementRange }
            | {
                  availability: 'insufficient';
                  reason: 'no-clips' | 'no-signal' | 'render-busy' | 'render-failed' | 'stale-revision';
                  provenance: 'offline-render';
                  range: CompleteMixAnalysisMeasurementRange | null;
              };
        overallLevel: { peakDb: number; rmsDb: number; loudnessLufs: number | null };
        frequencyBalance: {
            sub: number | null;
            bass: number | null;
            lowMid: number | null;
            mid: number | null;
            highMid: number | null;
            high: number | null;
        };
        trackLevels: Array<{
            trackId: string;
            trackName: string;
            peakDb: number;
            rmsDb: number;
            loudnessLufs: number | null;
            isMuted: boolean;
            isSoloed: boolean;
            isClipping: boolean;
        }>;
        issues: Array<{
            severity: 'info' | 'warning' | 'critical';
            category: 'level' | 'frequency' | 'stereo' | 'dynamics';
            message: string;
            trackId?: string;
        }>;
        suggestions: string[];
    };
};

export function completeMixAnalysis(input: CompleteMixAnalysisInput): void {
    if (!isCurrentMixAnalysisRun(input.token)) {
        return;
    }

    mixAnalysisStore.update((state) => {
        if (!state) {
            return {
                result: input.result,
                isAnalyzing: false,
                panelOpen: true,
            };
        }

        return {
            ...state,
            result: input.result,
            isAnalyzing: false,
            panelOpen: true,
        };
    });
}
