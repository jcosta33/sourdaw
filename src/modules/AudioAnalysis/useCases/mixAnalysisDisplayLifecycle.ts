type MixAnalysisDisplayIssue = {
    severity: 'info' | 'warning' | 'critical';
    category: 'level' | 'frequency' | 'stereo' | 'dynamics';
    message: string;
    trackId?: string;
};

type MixAnalysisDisplayMeasurementRange = {
    startBeat: number;
    endBeat: number;
    durationSeconds: number;
    truncated: boolean;
};

type MixAnalysisDisplayEvidenceStatus =
    | { availability: 'measured'; provenance: 'offline-render'; range: MixAnalysisDisplayMeasurementRange }
    | {
          availability: 'insufficient';
          reason: 'no-clips' | 'no-signal' | 'render-busy' | 'render-failed' | 'stale-revision';
          provenance: 'offline-render';
          range: MixAnalysisDisplayMeasurementRange | null;
      };

type MixAnalysisDisplayResult = {
    timestamp: number;
    status: MixAnalysisDisplayEvidenceStatus;
    overallLevel: { peakDb: number; rmsDb: number; loudnessLufs: number | null };
    /** Per-band pink-noise-calibrated levels in dB; `null` marks an unresolvable band. */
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
    issues: MixAnalysisDisplayIssue[];
    suggestions: string[];
};

type CompleteMixAnalysisDisplayInput = {
    token: number;
    result: MixAnalysisDisplayResult;
};

type FailMixAnalysisDisplayInput = {
    token: number;
};

export type MixAnalysisDisplayLifecycle = {
    begin: () => number | null;
    complete: (input: CompleteMixAnalysisDisplayInput) => void;
    fail: (input: FailMixAnalysisDisplayInput) => void;
};

let registeredLifecycle: MixAnalysisDisplayLifecycle | null = null;

function registered(member: keyof MixAnalysisDisplayLifecycle): MixAnalysisDisplayLifecycle {
    if (registeredLifecycle === null) {
        throw new Error(
            `mixAnalysisDisplayLifecycle.${member}: the mix analysis display lifecycle is not registered; call setMixAnalysisDisplayLifecycle() from #/app/bootstrap (bootstrap does this)`
        );
    }
    return registeredLifecycle;
}

export const mixAnalysisDisplayLifecycle: MixAnalysisDisplayLifecycle = {
    begin: () => registered('begin').begin(),
    complete: (input) => {
        registered('complete').complete(input);
    },
    fail: (input) => {
        registered('fail').fail(input);
    },
};

export function setMixAnalysisDisplayLifecyclePort(lifecycle: MixAnalysisDisplayLifecycle): void {
    registeredLifecycle = lifecycle;
}
