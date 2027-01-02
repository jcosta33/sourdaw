import { type FrequencyBand } from '../models/MixComparisonTypes';

/**
 * Pure audio-signal helpers used by `analyzeMix`. Owned by AudioAnalysis
 * (previously sourced from AiRuntime); moving them here breaks the
 * `AudioAnalysis ↔ AiRuntime` barrel cycle without changing behaviour.
 */

export const SILENCE_FLOOR_DB = -100;

/**
 * Where a measurement came from. Mix analysis renders the arrangement offline
 * over a stated range so verdicts are deterministic and reproducible.
 */
export type MixEvidenceProvenance = 'offline-render';

export type MixMeasurementRange = {
    startBeat: number;
    endBeat: number;
    durationSeconds: number;
    truncated: boolean;
};

/**
 * Whether the offline render carried enough program evidence to advise on.
 * Silence, empty arrangements, and interrupted renders are reported explicitly
 * as insufficient instead of being advised on.
 */
export type MixEvidenceStatus =
    | { availability: 'measured'; provenance: MixEvidenceProvenance; range: MixMeasurementRange }
    | {
          availability: 'insufficient';
          reason: 'no-clips' | 'no-signal' | 'render-busy' | 'render-failed' | 'stale-revision';
          provenance: MixEvidenceProvenance;
          range: MixMeasurementRange | null;
      };

export type LevelReading = { peakDb: number; rmsDb: number; loudnessLufs: number | null };

export type FrequencyBands = {
    sub: number | null;
    bass: number | null;
    lowMid: number | null;
    mid: number | null;
    highMid: number | null;
    high: number | null;
};

const TOTAL_OCTAVE_SPAN = Math.log2(20000 / 20);

const PINK_BAND_OCTAVES: ReadonlyArray<{
    key: keyof FrequencyBands;
    octaves: number;
    energy: (bandEnergy: Readonly<Record<FrequencyBand, number>>) => number;
}> = [
    { key: 'sub', octaves: Math.log2(60 / 20), energy: (b) => b.sub },
    { key: 'bass', octaves: Math.log2(250 / 60), energy: (b) => b.bass },
    { key: 'lowMid', octaves: Math.log2(500 / 250), energy: (b) => b['low-mid'] },
    { key: 'mid', octaves: Math.log2(2000 / 500), energy: (b) => b.mid },
    { key: 'highMid', octaves: Math.log2(8000 / 2000), energy: (b) => b['high-mid'] + b.presence },
    { key: 'high', octaves: Math.log2(20000 / 8000), energy: (b) => b.air },
];

/**
 * Calibrate per-band energy shares against an ideal pink-noise (-3 dB/octave)
 * spectrum anchored at `referenceRmsDb`. Equal energy per octave reads flat
 * across all six bands so neutral pink noise produces ~0 dB band deltas.
 */
export function computePinkNormalizedBands(
    bandEnergy: Readonly<Record<FrequencyBand, number>> | null,
    referenceRmsDb: number
): FrequencyBands {
    if (bandEnergy === null) {
        return {
            sub: null,
            bass: null,
            lowMid: null,
            mid: null,
            highMid: null,
            high: null,
        };
    }

    const bands = {} as FrequencyBands;
    for (const { key, octaves, energy } of PINK_BAND_OCTAVES) {
        const share = energy(bandEnergy);
        const pinkShare = octaves / TOTAL_OCTAVE_SPAN;
        if (!Number.isFinite(share) || share <= 0) {
            bands[key] = SILENCE_FLOOR_DB;
        } else {
            bands[key] = Math.max(SILENCE_FLOOR_DB, referenceRmsDb + 10 * Math.log10(share / pinkShare));
        }
    }

    return bands;
}

export type TrackLevelSummary = {
    trackId: string;
    trackName: string;
    peakDb: number;
    rmsDb: number;
    loudnessLufs: number | null;
    isMuted: boolean;
    isSoloed: boolean;
    isClipping: boolean;
};

export type MixIssue = {
    severity: 'info' | 'warning' | 'critical';
    category: 'level' | 'frequency' | 'stereo' | 'dynamics';
    message: string;
    trackId?: string;
};

type InsufficientReason = Extract<MixEvidenceStatus, { availability: 'insufficient' }>['reason'];

const INSUFFICIENT_ISSUE_MESSAGES: Record<InsufficientReason, string> = {
    'no-clips': 'No clips in the arrangement — no mix evidence was measured',
    'no-signal': 'No signal rendered over the measured range — the mix is silent or muted',
    'render-busy': 'Offline renderer is busy — no mix evidence was measured',
    'render-failed': 'Offline mix render failed — no mix evidence was measured',
    'stale-revision': 'Project changed during offline measurement — no mix evidence was measured',
};

const INSUFFICIENT_SUGGESTIONS: Record<InsufficientReason, string> = {
    'no-clips': 'Add audio or MIDI clips to the arrangement before asking for mix advice',
    'no-signal': 'Check track mutes, solo state, and clip levels over the measured range before asking for mix advice',
    'render-busy': 'Wait for the active render or export to finish, then refresh mix analysis',
    'render-failed': 'Verify track routing and audio sources, then refresh mix analysis',
    'stale-revision': 'Refresh mix analysis once edits finish to measure the current project',
};

function powerAverageDb(a: number, b: number): number {
    const meanPower = (10 ** (a / 10) + 10 ** (b / 10)) / 2;
    if (!Number.isFinite(meanPower) || meanPower <= 0) {
        return SILENCE_FLOOR_DB;
    }
    return Math.max(SILENCE_FLOOR_DB, 10 * Math.log10(meanPower));
}

export type DetectIssuesInput = {
    masterLevels: LevelReading;
    bands: FrequencyBands;
    trackLevels: TrackLevelSummary[];
    status: MixEvidenceStatus;
};

function detectSpectralIssues(bands: FrequencyBands): MixIssue[] {
    const issues: MixIssue[] = [];

    // A band comparison only runs when every band it compares was resolvable;
    // null means "not measured", and advice on unmeasured bands is invented.
    if (bands.sub !== null && bands.bass !== null && bands.mid !== null && bands.high !== null) {
        const lowEnergy = powerAverageDb(bands.sub, bands.bass);
        const highEnergy = powerAverageDb(bands.mid, bands.high);
        if (lowEnergy - highEnergy > 6) {
            issues.push({
                severity: 'warning',
                category: 'frequency',
                message: `Mix is muddy — low-end energy exceeds mids/highs by ${(lowEnergy - highEnergy).toFixed(1)} dB`,
            });
        }
    }

    if (bands.highMid !== null && bands.mid !== null && bands.highMid - bands.mid > 6) {
        issues.push({
            severity: 'warning',
            category: 'frequency',
            message: `Mix is harsh — high-mid energy exceeds mids by ${(bands.highMid - bands.mid).toFixed(1)} dB`,
        });
    }

    return issues;
}

function detectTrackDiscrepancyIssue(trackLevels: TrackLevelSummary[]): MixIssue | null {
    const activeTracks = trackLevels.filter((track) => !track.isMuted && track.peakDb > SILENCE_FLOOR_DB);
    if (activeTracks.length < 2) {
        return null;
    }

    const peaks = activeTracks.map((track) => track.peakDb);
    const maxPeak = Math.max(...peaks);
    const minPeak = Math.min(...peaks);
    if (maxPeak - minPeak <= 20) {
        return null;
    }

    const loudest = activeTracks.find((track) => track.peakDb === maxPeak);
    const quietest = activeTracks.find((track) => track.peakDb === minPeak);
    return {
        severity: 'info',
        category: 'level',
        message: `Track levels differ by ${(maxPeak - minPeak).toFixed(1)} dB (${loudest?.trackName} vs ${quietest?.trackName})`,
    };
}

export function detectIssues({ masterLevels, bands, trackLevels, status }: DetectIssuesInput): MixIssue[] {
    const issues: MixIssue[] = [];

    if (status.availability === 'insufficient') {
        issues.push({
            severity: 'info',
            category: 'level',
            message: INSUFFICIENT_ISSUE_MESSAGES[status.reason],
        });
        return issues;
    }

    for (const tl of trackLevels) {
        if (tl.isClipping) {
            issues.push({
                severity: 'critical',
                category: 'level',
                message: `${tl.trackName} is clipping at ${tl.peakDb.toFixed(1)} dBTP`,
                trackId: tl.trackId,
            });
        }
    }

    if (masterLevels.peakDb > -3) {
        issues.push({
            severity: 'warning',
            category: 'level',
            message: `Master true peak is ${masterLevels.peakDb.toFixed(1)} dBTP — low headroom`,
        });
    }

    issues.push(...detectSpectralIssues(bands));

    for (const tl of trackLevels) {
        if (tl.isMuted) {
            issues.push({
                severity: 'info',
                category: 'level',
                message: `${tl.trackName} is muted`,
                trackId: tl.trackId,
            });
        }
    }

    const discrepancy = detectTrackDiscrepancyIssue(trackLevels);
    if (discrepancy !== null) {
        issues.push(discrepancy);
    }

    return issues;
}

export type GenerateSuggestionsInput = {
    masterLevels: LevelReading;
    bands: FrequencyBands;
    trackLevels: TrackLevelSummary[];
    issues: MixIssue[];
    status: MixEvidenceStatus;
};

function generateSpectralSuggestions(bands: FrequencyBands): string[] {
    const suggestions: string[] = [];

    if (bands.sub !== null && bands.bass !== null && bands.mid !== null && bands.high !== null) {
        const lowEnergy = powerAverageDb(bands.sub, bands.bass);
        const highEnergy = powerAverageDb(bands.mid, bands.high);
        if (lowEnergy - highEnergy > 6) {
            suggestions.push('Consider applying a high-pass filter on non-bass tracks to reduce low-end buildup');
        }
    }

    if (bands.highMid !== null && bands.mid !== null && bands.highMid - bands.mid > 6) {
        suggestions.push('Consider a gentle cut around 2–8 kHz on bright tracks to tame harshness');
    }

    return suggestions;
}

export function generateSuggestions({
    masterLevels,
    bands,
    trackLevels,
    issues,
    status,
}: GenerateSuggestionsInput): string[] {
    const suggestions: string[] = [];

    if (status.availability === 'insufficient') {
        suggestions.push(INSUFFICIENT_SUGGESTIONS[status.reason]);
        return suggestions;
    }

    for (const tl of trackLevels) {
        if (tl.isClipping) {
            const overshoot = tl.peakDb + 0.5;
            suggestions.push(`${tl.trackName} is clipping — reduce gain by at least ${overshoot.toFixed(1)} dB`);
        }
    }

    if (masterLevels.peakDb > -3) {
        const reduction = masterLevels.peakDb + 6;
        suggestions.push(
            `Master is hot at ${masterLevels.peakDb.toFixed(1)} dBTP — reduce by ${reduction.toFixed(1)} dB to leave headroom for mastering`
        );
    }

    suggestions.push(...generateSpectralSuggestions(bands));

    // The healthy verdict requires measured evidence: an insufficient render or
    // unresolved band never earns a clean bill of health.
    if (issues.length === 0) {
        suggestions.push('Mix has good frequency balance and healthy levels');
    }

    return suggestions;
}
