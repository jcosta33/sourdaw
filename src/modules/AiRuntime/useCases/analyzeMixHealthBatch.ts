import { markerStore, type Track } from '#/modules/Arrangement/stores';
import { analyzeRelationalMixDiagnostics } from '#/modules/AudioAnalysis/useCases';
import { type renderAgentMeasurementScope } from '#/modules/AudioRendering/useCases';
import { readSecondsAtBeat } from '#/modules/Transport/stores';
import { toLevelDb } from '#/utils/audioLevelLaw';

import { readAgentResourceLimits } from '../stores/agentResourceLimitsStore';

const TRACK_PAN_FULL_SCALE = 50;
const MAX_MASKING_CONFLICTS = 8;

type ScopeRender = Awaited<ReturnType<typeof renderAgentMeasurementScope>>;
type RenderedTarget = Extract<ScopeRender, { status: 'rendered' }>['targets'][number];
type LiveAudibility = RenderedTarget['liveAudibility'];

type RelationalDiagnostics = ReturnType<typeof analyzeRelationalMixDiagnostics>;
type RelationalTrackSummary = RelationalDiagnostics['tracks'][number];
type RelationalAudioMetricsSummary = NonNullable<RelationalDiagnostics['mixBalance']['master']>;
type CrossTrackMaskingConflict = RelationalDiagnostics['maskingHotspots'][number];

type UnmeasuredPart = { target: string; reason: string };

type MeasuredStrip = {
    track: Track;
    liveAudibility: LiveAudibility;
    metrics: RelationalTrackSummary | null;
    unmeasuredReason: string | null;
};

type MasterRenderedDescriptor = { kind: 'master'; label: string; track: Track | null };
type StripRenderedDescriptor = { kind: 'track' | 'bus'; label: string; track: Track };

type RenderedEntry = { descriptor: MasterRenderedDescriptor | StripRenderedDescriptor; target: RenderedTarget };

type StripRenderedEntry = { descriptor: StripRenderedDescriptor; target: RenderedTarget };

type AnalyzeMixHealthBatchInput = {
    classified: {
        masterTrack: Track | null;
        contentTracks: Track[];
        busTracks: Track[];
        unsupportedTracks: Track[];
    };
    fallback: { soloActive: boolean; audibilityByTrackId: ReadonlyMap<string, LiveAudibility> };
    batch: {
        soloActive: boolean | null;
        rendered: RenderedEntry[];
        refusalReasonsByKey: ReadonlyMap<string, string>;
        unmeasured: readonly UnmeasuredPart[];
    };
    measuredEndBeat: number;
    measuredSeconds: number;
    truncatedRange: {
        measuredEndBeat: number;
        arrangementEndBeat: number;
        measuredSeconds: number;
        fullSeconds: number;
    } | null;
    countAnalysis: () => void;
};

type MixHealthAnalysisResult = {
    hasMeasurements: boolean;
    soloActive: boolean;
    range: { startBeat: number; endBeat: number; measuredSeconds: number } | null;
    truncatedRange: AnalyzeMixHealthBatchInput['truncatedRange'];
    master: {
        track: Track | null;
        liveAudibility: LiveAudibility;
        metrics: RelationalAudioMetricsSummary | null;
        unmeasuredReason: string | null;
    };
    tracks: MeasuredStrip[];
    buses: MeasuredStrip[];
    unsupportedTracks: Array<{ track: Track; unmeasuredReason: string }>;
    mixBalance: RelationalDiagnostics['mixBalance'] | null;
    maskingHotspots: readonly CrossTrackMaskingConflict[];
    maskingUnmeasuredReason: string | null;
    audibleTrackCountForMasking: number;
    unmeasured: UnmeasuredPart[];
};

const EMPTY_PAN_SPREAD: RelationalDiagnostics['mixBalance']['panSpread'] = {
    leftCount: 0,
    centerCount: 0,
    rightCount: 0,
    minPan: 0,
    maxPan: 0,
    averagePan: 0,
};

function isTrackRenderedEntry(entry: RenderedEntry): entry is StripRenderedEntry {
    return entry.descriptor.kind === 'track';
}

function isBusRenderedEntry(entry: RenderedEntry): entry is StripRenderedEntry {
    return entry.descriptor.kind === 'bus';
}

function buildMeasuredSections(measuredEndBeat: number) {
    const sections = markerStore.value?.sections ?? [];
    return sections
        .map((section) => ({
            sectionId: section.id,
            label: section.name,
            startSec: readSecondsAtBeat({ beat: Math.max(0, section.startBeat) }),
            endSec: readSecondsAtBeat({ beat: Math.min(measuredEndBeat, section.endBeat) }),
        }))
        .filter((section) => section.endSec > section.startSec);
}

function toMixTrackInput(track: Track, buffer: AudioBuffer) {
    return {
        trackId: track.id,
        name: track.name,
        gainDb: toLevelDb(track.gain) ?? undefined,
        pan: Math.max(-1, Math.min(1, track.pan / TRACK_PAN_FULL_SCALE)),
        sendCount: track.sends.length,
        buffer,
    };
}

function resolveAudibleMixAnalysis(input: {
    renderedTracks: readonly StripRenderedEntry[];
    trackSummaryById: ReadonlyMap<string, RelationalTrackSummary>;
    diagnostics: RelationalDiagnostics | null;
    masterMetrics: RelationalAudioMetricsSummary | null;
    measuredSections: ReturnType<typeof buildMeasuredSections>;
}): {
    mixBalance: RelationalDiagnostics['mixBalance'];
    hotspots: readonly CrossTrackMaskingConflict[];
    unmeasuredReason: string | null;
    audibleTrackCount: number;
} {
    const audibleEntries = input.renderedTracks.filter(
        (entry) =>
            entry.target.liveAudibility === 'audible' &&
            input.trackSummaryById.get(entry.descriptor.track.id)?.silent === false
    );
    if (audibleEntries.length === 0) {
        return {
            mixBalance: {
                loudnessRanking: [],
                loudnessRankingMetric: null,
                panSpread: EMPTY_PAN_SPREAD,
                lowEndMonoWarnings: [],
                master: input.masterMetrics,
            },
            hotspots: [],
            unmeasuredReason: 'fewer than 2 audible rendered tracks',
            audibleTrackCount: 0,
        };
    }
    if (audibleEntries.length === input.renderedTracks.length && input.diagnostics !== null) {
        return {
            mixBalance: input.diagnostics.mixBalance,
            hotspots: audibleEntries.length >= 2 ? input.diagnostics.maskingHotspots : [],
            unmeasuredReason: audibleEntries.length >= 2 ? null : 'fewer than 2 audible rendered tracks',
            audibleTrackCount: audibleEntries.length,
        };
    }
    const audibleDiagnostics = analyzeRelationalMixDiagnostics({
        tracks: audibleEntries.map((entry) => toMixTrackInput(entry.descriptor.track, entry.target.buffer)),
        sections: input.measuredSections,
        maxMaskingConflicts: audibleEntries.length >= 2 ? MAX_MASKING_CONFLICTS : 0,
    });
    return {
        mixBalance: { ...audibleDiagnostics.mixBalance, master: input.masterMetrics },
        hotspots: audibleEntries.length >= 2 ? audibleDiagnostics.maskingHotspots : [],
        unmeasuredReason: audibleEntries.length >= 2 ? null : 'fewer than 2 audible rendered tracks',
        audibleTrackCount: audibleEntries.length,
    };
}

function buildTrackResults(input: {
    tracks: readonly Track[];
    kind: 'track' | 'bus';
    renderedById: ReadonlyMap<string, StripRenderedEntry>;
    summaryById: ReadonlyMap<string, RelationalTrackSummary>;
    refusalReasonsByKey: ReadonlyMap<string, string>;
    audibilityByTrackId: ReadonlyMap<string, LiveAudibility>;
    unmeasured: UnmeasuredPart[];
}): MeasuredStrip[] {
    const silentReason = 'rendered silence (no audible signal)';
    return input.tracks.map((track) => {
        const renderedEntry = input.renderedById.get(track.id);
        const summary = input.summaryById.get(track.id) ?? null;
        const liveAudibility =
            renderedEntry?.target.liveAudibility ?? input.audibilityByTrackId.get(track.id) ?? 'audible';
        if (summary?.silent) {
            input.unmeasured.push({ target: track.name, reason: silentReason });
            return { track, liveAudibility, metrics: summary, unmeasuredReason: silentReason };
        }
        if (summary !== null) {
            return { track, liveAudibility, metrics: summary, unmeasuredReason: null };
        }
        const reason = input.refusalReasonsByKey.get(`${input.kind}:${track.id}`) ?? 'no audio rendered';
        return { track, liveAudibility, metrics: null, unmeasuredReason: reason };
    });
}

function formatBeatForRange(beat: number): string {
    return Number.isInteger(beat) ? String(beat) : beat.toFixed(1);
}

function resolveMasterMeasurement(input: {
    masterTrack: Track | null;
    refusalReasonsByKey: ReadonlyMap<string, string>;
    masterEntry: RenderedEntry | null;
    masterMetrics: RelationalAudioMetricsSummary | null;
    audibilityByTrackId: ReadonlyMap<string, LiveAudibility>;
    unmeasured: UnmeasuredPart[];
}): MixHealthAnalysisResult['master'] {
    const masterLabel = input.masterTrack?.name ?? 'Master';
    let liveAudibility: LiveAudibility = 'audible';
    if (input.masterEntry !== null) {
        liveAudibility = input.masterEntry.target.liveAudibility;
    } else if (input.masterTrack !== null) {
        liveAudibility = input.audibilityByTrackId.get(input.masterTrack.id) ?? 'audible';
    }
    if (input.masterMetrics === null) {
        return {
            track: input.masterTrack,
            liveAudibility,
            metrics: null,
            unmeasuredReason: input.refusalReasonsByKey.get('master') ?? 'no audio rendered',
        };
    }
    if (input.masterMetrics.silent) {
        const reason = 'rendered silence (no audible signal)';
        input.unmeasured.push({ target: masterLabel, reason });
        return { track: input.masterTrack, liveAudibility, metrics: input.masterMetrics, unmeasuredReason: reason };
    }
    return { track: input.masterTrack, liveAudibility, metrics: input.masterMetrics, unmeasuredReason: null };
}

function collectExtraUnmeasured(
    unsupportedTracks: readonly Track[],
    batchUnmeasured: readonly UnmeasuredPart[],
    truncatedRange: AnalyzeMixHealthBatchInput['truncatedRange']
): UnmeasuredPart[] {
    const unmeasured: UnmeasuredPart[] = [...batchUnmeasured];
    if (truncatedRange !== null) {
        const limits = readAgentResourceLimits();
        const limitSeconds = Math.min(limits.measurementMeasuredSeconds, limits.measurementRenderedSeconds);
        const start = formatBeatForRange(truncatedRange.measuredEndBeat);
        const end = formatBeatForRange(truncatedRange.arrangementEndBeat);
        unmeasured.push({
            target: 'Arrangement tail',
            reason: `beats ${start}..${end} exceeded the measurement duration limit (${limitSeconds.toFixed(0)} s)`,
        });
    }
    for (const track of unsupportedTracks) {
        unmeasured.push({ target: track.name, reason: 'unsupported track kind for rendering' });
    }
    return unmeasured;
}

function runDiagnostics(
    batch: AnalyzeMixHealthBatchInput['batch'],
    measuredSections: ReturnType<typeof buildMeasuredSections>,
    countAnalysis: () => void
) {
    const masterEntry = batch.rendered.find((entry) => entry.descriptor.kind === 'master') ?? null;
    const renderedTracks = batch.rendered.filter(isTrackRenderedEntry);
    const renderedBuses = batch.rendered.filter(isBusRenderedEntry);

    for (let index = 0; index < batch.rendered.length; index++) {
        countAnalysis();
    }

    let diagnostics: RelationalDiagnostics | null = null;
    if (renderedTracks.length > 0 || masterEntry !== null) {
        diagnostics = analyzeRelationalMixDiagnostics({
            tracks: renderedTracks.map((entry) => toMixTrackInput(entry.descriptor.track, entry.target.buffer)),
            masterBuffer: masterEntry?.target.buffer,
            sections: measuredSections,
            maxMaskingConflicts: MAX_MASKING_CONFLICTS,
        });
    }
    let busDiagnostics: RelationalDiagnostics | null = null;
    if (renderedBuses.length > 0) {
        busDiagnostics = analyzeRelationalMixDiagnostics({
            tracks: renderedBuses.map((entry) => toMixTrackInput(entry.descriptor.track, entry.target.buffer)),
            sections: measuredSections,
            maxMaskingConflicts: 0,
        });
    }

    return { masterEntry, renderedTracks, renderedBuses, diagnostics, busDiagnostics };
}

function hasAnyMeasuredAudio(
    master: MixHealthAnalysisResult['master'],
    trackResults: readonly MeasuredStrip[],
    busResults: readonly MeasuredStrip[]
): boolean {
    if (master.metrics !== null && !master.metrics.silent) {
        return true;
    }
    return (
        trackResults.some((item) => item.metrics !== null && !item.metrics.silent) ||
        busResults.some((item) => item.metrics !== null && !item.metrics.silent)
    );
}

/**
 * Reduces rendered master, track, and bus `AudioBuffer`s into pure numeric/string Mix Health
 * diagnostics without retaining any buffer references.
 */
export function analyzeMixHealthBatch(input: AnalyzeMixHealthBatchInput): MixHealthAnalysisResult {
    const { classified, fallback, batch, measuredEndBeat, measuredSeconds, truncatedRange } = input;
    const measuredSections = buildMeasuredSections(measuredEndBeat);
    const { masterEntry, renderedTracks, renderedBuses, diagnostics, busDiagnostics } = runDiagnostics(
        batch,
        measuredSections,
        input.countAnalysis
    );
    const trackSummaryById = new Map((diagnostics?.tracks ?? []).map((summary) => [summary.trackId, summary]));
    const busSummaryById = new Map((busDiagnostics?.tracks ?? []).map((summary) => [summary.trackId, summary]));
    const unmeasured = collectExtraUnmeasured(classified.unsupportedTracks, batch.unmeasured, truncatedRange);
    const master = resolveMasterMeasurement({
        masterTrack: classified.masterTrack,
        refusalReasonsByKey: batch.refusalReasonsByKey,
        masterEntry,
        masterMetrics: diagnostics?.mixBalance.master ?? null,
        audibilityByTrackId: fallback.audibilityByTrackId,
        unmeasured,
    });
    const trackResults = buildTrackResults({
        tracks: classified.contentTracks,
        kind: 'track',
        renderedById: new Map(renderedTracks.map((entry) => [entry.descriptor.track.id, entry])),
        summaryById: trackSummaryById,
        refusalReasonsByKey: batch.refusalReasonsByKey,
        audibilityByTrackId: fallback.audibilityByTrackId,
        unmeasured,
    });
    const busResults = buildTrackResults({
        tracks: classified.busTracks,
        kind: 'bus',
        renderedById: new Map(renderedBuses.map((entry) => [entry.descriptor.track.id, entry])),
        summaryById: busSummaryById,
        refusalReasonsByKey: batch.refusalReasonsByKey,
        audibilityByTrackId: fallback.audibilityByTrackId,
        unmeasured,
    });
    const audibleAnalysis = resolveAudibleMixAnalysis({
        renderedTracks,
        trackSummaryById,
        diagnostics,
        masterMetrics: master.metrics,
        measuredSections,
    });
    if (audibleAnalysis.unmeasuredReason !== null) {
        unmeasured.push({ target: 'Cross-track frequency masking', reason: audibleAnalysis.unmeasuredReason });
    }
    const hasMeasurements = hasAnyMeasuredAudio(master, trackResults, busResults);

    return {
        hasMeasurements,
        soloActive: batch.soloActive ?? fallback.soloActive,
        range: { startBeat: 0, endBeat: measuredEndBeat, measuredSeconds },
        truncatedRange,
        master,
        tracks: trackResults,
        buses: busResults,
        unsupportedTracks: classified.unsupportedTracks.map((track) => ({
            track,
            unmeasuredReason: 'unsupported track kind for rendering',
        })),
        mixBalance: hasMeasurements ? audibleAnalysis.mixBalance : null,
        maskingHotspots: audibleAnalysis.hotspots,
        maskingUnmeasuredReason: audibleAnalysis.unmeasuredReason,
        audibleTrackCountForMasking: audibleAnalysis.audibleTrackCount,
        unmeasured,
    };
}
