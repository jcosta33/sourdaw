export type MixIssue = {
    severity: 'info' | 'warning' | 'critical';
    category: 'level' | 'frequency' | 'stereo' | 'dynamics';
    message: string;
    trackId?: string;
};

export type MixMeasurementRange = {
    startBeat: number;
    endBeat: number;
    durationSeconds: number;
    truncated: boolean;
};

/**
 * Whether the offline render carried enough program evidence to advise on.
 * An insufficient measurement never counts as a healthy mix.
 */
export type MixEvidenceStatus =
    | { availability: 'measured'; provenance: 'offline-render'; range: MixMeasurementRange }
    | {
          availability: 'insufficient';
          reason: 'no-clips' | 'no-signal' | 'render-busy' | 'render-failed' | 'stale-revision';
          provenance: 'offline-render';
          range: MixMeasurementRange | null;
      };

export type MixAnalysis = {
    timestamp: number;
    status: MixEvidenceStatus;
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
    issues: MixIssue[];
    suggestions: string[];
};
