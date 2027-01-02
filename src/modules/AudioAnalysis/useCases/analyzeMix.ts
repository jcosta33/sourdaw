import { getTrackEligibility } from '#/modules/Arrangement/stores';
import { getLastClipEndBeat, getTrackStoreState } from '#/modules/Arrangement/useCases';
import { renderAgentMeasurementScope } from '#/modules/AudioRendering/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { readBeatAtSamples, readSecondsAtBeat } from '#/modules/Transport/stores';

import { type AgentObjectiveMetricEntry } from '../models/AgentObjectiveAnalysisTypes';
import { type FrequencyBand } from '../models/MixComparisonTypes';
import {
    type FrequencyBands,
    type MixEvidenceStatus,
    type MixIssue,
    type MixMeasurementRange,
    SILENCE_FLOOR_DB,
    computePinkNormalizedBands,
    detectIssues,
    generateSuggestions,
} from '../services/mixAnalysisHelpers';

import { measureAgentScopeRender } from './measureAgentScopeRender';

const MAX_MIX_ANALYSIS_SECONDS = 600;
const MIX_ANALYSIS_SAMPLE_RATE = 48_000;
const CLIP_THRESHOLD_DBTP = -0.5;
const SILENT_TRACK_REFUSAL_CODES = new Set(['empty-render', 'muted-contributor', 'disabled-contributor']);

const REQUIRED_FREQUENCY_BANDS: readonly FrequencyBand[] = [
    'sub',
    'bass',
    'low-mid',
    'mid',
    'high-mid',
    'presence',
    'air',
];

export type AnalyzeMixOutput = {
    timestamp: number;
    /** Whether this render carried enough program evidence to advise on, and its stated range. */
    status: MixEvidenceStatus;
    overallLevel: { peakDb: number; rmsDb: number; loudnessLufs: number | null };
    /** Per-band pink-noise-calibrated levels in dB; `null` marks an unresolvable band. */
    frequencyBalance: FrequencyBands;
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

type InsufficientReason = Extract<MixEvidenceStatus, { availability: 'insufficient' }>['reason'];

function abortWithSignal(signal?: AbortSignal): never {
    signal?.throwIfAborted();
    throw new DOMException('The operation was aborted.', 'AbortError');
}

function mapRefusalReason(code: string): InsufficientReason {
    if (code === 'render-busy') {
        return 'render-busy';
    }
    if (code === 'stale-revision') {
        return 'stale-revision';
    }
    if (code === 'empty-render') {
        return 'no-signal';
    }
    return 'render-failed';
}

function readNumericMetric(entry: AgentObjectiveMetricEntry | undefined): number | null {
    if (entry?.status === 'measured' && typeof entry.value === 'number' && Number.isFinite(entry.value)) {
        return entry.value;
    }
    return null;
}

function isBandEnergyRecord(value: unknown): value is Readonly<Record<string, number>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBandEnergyMetric(
    entry: AgentObjectiveMetricEntry | undefined
): Readonly<Record<FrequencyBand, number>> | null {
    if (entry?.status !== 'measured' || !isBandEnergyRecord(entry.value)) {
        return null;
    }
    const record = entry.value;
    const bandEnergy = {} as Record<FrequencyBand, number>;
    for (const band of REQUIRED_FREQUENCY_BANDS) {
        const share = record[band];
        if (typeof share !== 'number') {
            return null;
        }
        bandEnergy[band] = share;
    }
    return bandEnergy;
}

function buildInsufficientResult(reason: InsufficientReason, range: MixMeasurementRange | null): AnalyzeMixOutput {
    const status: MixEvidenceStatus = {
        availability: 'insufficient',
        reason,
        provenance: 'offline-render',
        range,
    };
    const masterLevels = { peakDb: SILENCE_FLOOR_DB, rmsDb: SILENCE_FLOOR_DB, loudnessLufs: null };
    const frequencyBalance: FrequencyBands = {
        sub: null,
        bass: null,
        lowMid: null,
        mid: null,
        highMid: null,
        high: null,
    };
    const trackLevels: AnalyzeMixOutput['trackLevels'] = [];
    const issues = detectIssues({ masterLevels, bands: frequencyBalance, trackLevels, status });
    const suggestions = generateSuggestions({ masterLevels, bands: frequencyBalance, trackLevels, issues, status });

    return {
        timestamp: Date.now(),
        status,
        overallLevel: masterLevels,
        frequencyBalance,
        trackLevels,
        issues,
        suggestions,
    };
}

function silentTrackSummary(track: {
    id: string;
    name: string;
    muted: boolean;
    soloed: boolean;
}): AnalyzeMixOutput['trackLevels'][number] {
    return {
        trackId: track.id,
        trackName: track.name,
        peakDb: SILENCE_FLOOR_DB,
        rmsDb: SILENCE_FLOOR_DB,
        loudnessLufs: null,
        isMuted: track.muted,
        isSoloed: track.soloed,
        isClipping: false,
    };
}

function resolveMeasurementRange(): MixMeasurementRange | null {
    const arrangementEndBeat = getLastClipEndBeat();
    if (!Number.isFinite(arrangementEndBeat) || arrangementEndBeat <= 0) {
        return null;
    }

    const startSeconds = readSecondsAtBeat({ beat: 0 });
    const fullSeconds = readSecondsAtBeat({ beat: arrangementEndBeat }) - startSeconds;
    if (!Number.isFinite(fullSeconds) || fullSeconds <= 0) {
        return null;
    }

    let measuredEndBeat = arrangementEndBeat;
    let truncated = false;
    let durationSeconds = fullSeconds;

    if (fullSeconds > MAX_MIX_ANALYSIS_SECONDS) {
        const cappedBeat = readBeatAtSamples({
            samples: Math.floor(MAX_MIX_ANALYSIS_SECONDS * MIX_ANALYSIS_SAMPLE_RATE),
            sampleRate: MIX_ANALYSIS_SAMPLE_RATE,
        });
        if (!Number.isFinite(cappedBeat) || cappedBeat <= 0) {
            return null;
        }
        measuredEndBeat = Math.min(arrangementEndBeat, cappedBeat);
        truncated = measuredEndBeat < arrangementEndBeat;
        durationSeconds = readSecondsAtBeat({ beat: measuredEndBeat }) - startSeconds;
        if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
            return null;
        }
    }

    return {
        startBeat: 0,
        endBeat: measuredEndBeat,
        durationSeconds,
        truncated,
    };
}

type MasterScopeMeasurement =
    | { status: 'insufficient'; reason: InsufficientReason }
    | {
          status: 'measured';
          masterLevels: AnalyzeMixOutput['overallLevel'];
          frequencyBalance: FrequencyBands;
      };

type SingleTrackMeasurement =
    | { status: 'insufficient'; reason: InsufficientReason }
    | { status: 'measured'; summary: AnalyzeMixOutput['trackLevels'][number] };

type TrackLevelsMeasurement =
    | { status: 'insufficient'; reason: InsufficientReason }
    | { status: 'measured'; trackLevels: AnalyzeMixOutput['trackLevels'] };

type ContentTrack = { id: string; name: string; muted: boolean; soloed: boolean; disabled: boolean };

async function measureMasterScope(
    range: MixMeasurementRange,
    sourceRevision: string,
    signal?: AbortSignal
): Promise<MasterScopeMeasurement> {
    const masterRender = await renderAgentMeasurementScope({
        scope: { kind: 'master' },
        startBeat: range.startBeat,
        endBeat: range.endBeat,
        sourceRevision,
        signal,
    });

    if (masterRender.status === 'cancelled') {
        abortWithSignal(signal);
    }
    if (masterRender.status === 'refused') {
        return { status: 'insufficient', reason: mapRefusalReason(masterRender.code) };
    }

    const masterTarget = masterRender.targets[0];
    if (!masterTarget) {
        return { status: 'insufficient', reason: 'no-signal' };
    }

    const masterMeasured = measureAgentScopeRender(masterTarget.buffer, [
        'integratedLoudness',
        'truePeak',
        'rms',
        'frequencyBandEnergy',
    ]);
    const truePeakDb = readNumericMetric(masterMeasured.truePeak);
    if (truePeakDb === null) {
        return { status: 'insufficient', reason: 'no-signal' };
    }

    const rmsDb = readNumericMetric(masterMeasured.rms) ?? SILENCE_FLOOR_DB;
    const loudnessLufs = readNumericMetric(masterMeasured.integratedLoudness);
    const bandEnergy = readBandEnergyMetric(masterMeasured.frequencyBandEnergy);
    const masterLevels = { peakDb: truePeakDb, rmsDb, loudnessLufs };

    return {
        status: 'measured',
        masterLevels,
        frequencyBalance: computePinkNormalizedBands(bandEnergy, masterLevels.rmsDb),
    };
}

async function measureSingleTrack(
    track: ContentTrack,
    range: MixMeasurementRange,
    sourceRevision: string,
    signal?: AbortSignal
): Promise<SingleTrackMeasurement> {
    if (track.muted || track.disabled) {
        return { status: 'measured', summary: silentTrackSummary(track) };
    }

    const trackRender = await renderAgentMeasurementScope({
        scope: { kind: 'tracks', ids: [track.id] },
        startBeat: range.startBeat,
        endBeat: range.endBeat,
        sourceRevision,
        signal,
    });

    if (trackRender.status === 'cancelled') {
        abortWithSignal(signal);
    }
    if (trackRender.status === 'refused') {
        if (SILENT_TRACK_REFUSAL_CODES.has(trackRender.code)) {
            return { status: 'measured', summary: silentTrackSummary(track) };
        }
        return { status: 'insufficient', reason: mapRefusalReason(trackRender.code) };
    }

    const trackTarget = trackRender.targets[0];
    if (!trackTarget || trackTarget.liveAudibility === 'solo-suppressed') {
        return { status: 'measured', summary: silentTrackSummary(track) };
    }

    const trackMeasured = measureAgentScopeRender(trackTarget.buffer, ['truePeak', 'rms', 'integratedLoudness']);
    const peakDb = readNumericMetric(trackMeasured.truePeak) ?? SILENCE_FLOOR_DB;
    const trackRmsDb = readNumericMetric(trackMeasured.rms) ?? SILENCE_FLOOR_DB;
    const trackLoudnessLufs = readNumericMetric(trackMeasured.integratedLoudness);

    return {
        status: 'measured',
        summary: {
            trackId: track.id,
            trackName: track.name,
            peakDb,
            rmsDb: trackRmsDb,
            loudnessLufs: trackLoudnessLufs,
            isMuted: track.muted,
            isSoloed: track.soloed,
            isClipping: peakDb > CLIP_THRESHOLD_DBTP,
        },
    };
}

async function measureTrackLevels(
    range: MixMeasurementRange,
    sourceRevision: string,
    signal?: AbortSignal
): Promise<TrackLevelsMeasurement> {
    const tracks = getTrackStoreState()?.tracks ?? [];
    const trackLevels: AnalyzeMixOutput['trackLevels'] = [];

    for (const track of tracks) {
        signal?.throwIfAborted();
        if (!getTrackEligibility(track.kind).rendersTrackContent) {
            continue;
        }
        const measured = await measureSingleTrack(track, range, sourceRevision, signal);
        if (measured.status === 'insufficient') {
            return measured;
        }
        trackLevels.push(measured.summary);
    }

    return { status: 'measured', trackLevels };
}

export async function analyzeMix(signal?: AbortSignal): Promise<AnalyzeMixOutput> {
    signal?.throwIfAborted();

    const range = resolveMeasurementRange();
    if (range === null) {
        return buildInsufficientResult('no-clips', null);
    }

    const sourceRevision = captureProjectRevision();
    const master = await measureMasterScope(range, sourceRevision, signal);
    if (master.status === 'insufficient') {
        return buildInsufficientResult(master.reason, range);
    }

    const tracks = await measureTrackLevels(range, sourceRevision, signal);
    if (tracks.status === 'insufficient') {
        return buildInsufficientResult(tracks.reason, range);
    }

    const { masterLevels, frequencyBalance } = master;
    const { trackLevels } = tracks;
    const status: MixEvidenceStatus = { availability: 'measured', provenance: 'offline-render', range };
    const issues = detectIssues({ masterLevels, bands: frequencyBalance, trackLevels, status });
    if (range.truncated) {
        issues.push({
            severity: 'info',
            category: 'level',
            message: `Analysis was capped to the first ${range.durationSeconds.toFixed(0)} s (beats 0–${range.endBeat.toFixed(1)})`,
        });
    }
    if (frequencyBalance.sub === null) {
        issues.push({
            severity: 'info',
            category: 'frequency',
            message: 'Measured range was too short for spectral balance analysis',
        });
    }

    const suggestions = generateSuggestions({
        masterLevels,
        bands: frequencyBalance,
        trackLevels,
        issues,
        status,
    });
    signal?.throwIfAborted();

    return {
        timestamp: Date.now(),
        status,
        overallLevel: masterLevels,
        frequencyBalance,
        trackLevels,
        issues,
        suggestions,
    };
}
