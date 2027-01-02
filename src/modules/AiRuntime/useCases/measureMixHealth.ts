import {
    deriveEffectiveAudibility,
    getTrackEligibility,
    shouldCreateLiveTrackStrip,
    soloModeStore,
    type Track,
} from '#/modules/Arrangement/stores';
import { getLastClipEndBeat } from '#/modules/Arrangement/useCases';
import { hostsPadOutputs } from '#/modules/AudioEngine/useCases';
import { renderAgentMeasurementScope } from '#/modules/AudioRendering/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { readBeatAtSamples } from '#/modules/Transport/stores';

import { createAiRuntimeError } from '../errors/AiRuntimeError';
import { readAgentResourceLimits } from '../stores/agentResourceLimitsStore';

import { analyzeMixHealthBatch } from './analyzeMixHealthBatch';
import { beginMeasurementRun } from './beginMeasurementRun';
import { readMeasurementRenderedSeconds } from './readMeasurementRenderedSeconds';

const MEASUREMENT_SAMPLE_RATE = 48_000;

type MeasureMixHealthInput = { tracks: readonly Track[]; signal?: AbortSignal };
type MixHealthMeasurement = ReturnType<typeof analyzeMixHealthBatch>;

type ScopeRender = Awaited<ReturnType<typeof renderAgentMeasurementScope>>;
type ScopeRefusalCode = Extract<ScopeRender, { status: 'refused' }>['code'];
type RenderedTarget = Extract<ScopeRender, { status: 'rendered' }>['targets'][number];
type LiveAudibility = RenderedTarget['liveAudibility'];

type ClassifiedTargets = {
    masterTrack: Track | null;
    contentTracks: Track[];
    busTracks: Track[];
    unsupportedTracks: Track[];
};

type RenderTargetDescriptor =
    | { kind: 'master'; label: string; scope: { kind: 'master' }; track: Track | null }
    | {
          kind: 'track' | 'bus';
          label: string;
          scope: { kind: 'tracks' | 'buses'; ids: readonly string[] };
          track: Track;
      };

type RenderedEntry = { descriptor: RenderTargetDescriptor; target: RenderedTarget };
type UnmeasuredPart = { target: string; reason: string };

type RenderBatchOutcome = {
    soloActive: boolean | null;
    rendered: RenderedEntry[];
    refusalReasonsByKey: Map<string, string>;
    unmeasured: UnmeasuredPart[];
};

const REFUSAL_REASONS: Readonly<Record<ScopeRefusalCode, string>> = {
    'empty-render': 'no audio rendered',
    'muted-contributor': 'cannot be measured in isolation because a contributor is muted',
    'disabled-contributor': 'cannot be measured in isolation because a contributor is disabled',
    'render-failed': 'offline render failed',
    'render-busy': 'another offline render is in progress',
    'unknown-target': 'target could not be resolved for rendering',
    'kind-mismatch': 'target could not be resolved for rendering',
    'stale-revision': 'project changed during measurement',
};

function targetKey(descriptor: RenderTargetDescriptor): string {
    return descriptor.kind === 'master' ? 'master' : `${descriptor.kind}:${descriptor.track.id}`;
}

function classifyTargets(tracks: readonly Track[]): ClassifiedTargets {
    const contentTracks: Track[] = [];
    const busTracks: Track[] = [];
    const unsupportedTracks: Track[] = [];
    let masterTrack: Track | null = null;

    for (const track of tracks) {
        if (track.kind === 'master') {
            masterTrack ??= track;
            continue;
        }
        const eligibility = getTrackEligibility(track.kind);
        if (eligibility.rendersTrackContent) {
            contentTracks.push(track);
        } else if (
            eligibility.acceptsRoutingEndpoint &&
            !eligibility.rendersTrackContent &&
            shouldCreateLiveTrackStrip(track, hostsPadOutputs)
        ) {
            busTracks.push(track);
        } else if (track.kind !== 'folder' && track.kind !== 'vca') {
            unsupportedTracks.push(track);
        }
    }

    return { masterTrack, contentTracks, busTracks, unsupportedTracks };
}

function computeFallbackAudibility(tracks: readonly Track[]): {
    soloActive: boolean;
    audibilityByTrackId: ReadonlyMap<string, LiveAudibility>;
} {
    const stripTrackIds = new Set(
        tracks
            .filter(
                (track) =>
                    !track.disabled &&
                    shouldCreateLiveTrackStrip(track, hostsPadOutputs) &&
                    tracks.filter((candidate) => candidate.id === track.id).length === 1
            )
            .map((track) => track.id)
    );
    const audibility = deriveEffectiveAudibility({
        tracks: [...tracks],
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
        stripTrackIds,
    });
    const audibilityByTrackId = new Map<string, LiveAudibility>();
    for (const track of tracks) {
        if (track.disabled) {
            audibilityByTrackId.set(track.id, 'disabled');
        } else if (track.muted) {
            audibilityByTrackId.set(track.id, 'muted');
        } else if (audibility.audibleByTrackId.get(track.id) === false) {
            audibilityByTrackId.set(track.id, 'solo-suppressed');
        } else {
            audibilityByTrackId.set(track.id, 'audible');
        }
    }
    return { soloActive: tracks.some((track) => track.soloed && !track.disabled), audibilityByTrackId };
}

function resolveMeasurementWindow(arrangementEndBeat: number):
    | { status: 'unmeasured'; reason: string }
    | {
          status: 'ready';
          measuredEndBeat: number;
          measuredSeconds: number;
          truncatedRange: {
              measuredEndBeat: number;
              arrangementEndBeat: number;
              measuredSeconds: number;
              fullSeconds: number;
          } | null;
      } {
    if (arrangementEndBeat <= 0) {
        return { status: 'unmeasured', reason: 'no clips in arrangement' };
    }
    const limits = readAgentResourceLimits();
    const maxSeconds = Math.min(limits.measurementMeasuredSeconds, limits.measurementRenderedSeconds);
    const fullSeconds = readMeasurementRenderedSeconds(arrangementEndBeat);
    if (fullSeconds <= maxSeconds) {
        return {
            status: 'ready',
            measuredEndBeat: arrangementEndBeat,
            measuredSeconds: fullSeconds,
            truncatedRange: null,
        };
    }
    const maxSamples = Math.floor(maxSeconds * MEASUREMENT_SAMPLE_RATE);
    const cappedEndBeat = Math.min(
        arrangementEndBeat,
        Math.max(0, readBeatAtSamples({ samples: maxSamples, sampleRate: MEASUREMENT_SAMPLE_RATE }))
    );
    if (cappedEndBeat <= 0) {
        return { status: 'unmeasured', reason: 'measurement duration limit is too short for this tempo' };
    }
    const measuredSeconds = readMeasurementRenderedSeconds(cappedEndBeat);
    return {
        status: 'ready',
        measuredEndBeat: cappedEndBeat,
        measuredSeconds,
        truncatedRange: { measuredEndBeat: cappedEndBeat, arrangementEndBeat, measuredSeconds, fullSeconds },
    };
}

function abortMeasurement(signal: AbortSignal | undefined): never {
    signal?.throwIfAborted();
    throw new DOMException('The operation was aborted.', 'AbortError');
}

function buildRenderQueue(classified: ClassifiedTargets): RenderTargetDescriptor[] {
    const master: RenderTargetDescriptor = {
        kind: 'master',
        label: classified.masterTrack?.name ?? 'Master',
        scope: { kind: 'master' },
        track: classified.masterTrack,
    };
    const tracks: RenderTargetDescriptor[] = classified.contentTracks.map((track) => ({
        kind: 'track',
        label: track.name,
        scope: { kind: 'tracks', ids: [track.id] },
        track,
    }));
    const buses: RenderTargetDescriptor[] = classified.busTracks.map((track) => ({
        kind: 'bus',
        label: track.name,
        scope: { kind: 'buses', ids: [track.id] },
        track,
    }));
    return [master, ...tracks, ...buses];
}

function buildUnmeasuredSnapshot(input: {
    classified: ClassifiedTargets;
    soloActive: boolean;
    audibilityByTrackId: ReadonlyMap<string, LiveAudibility>;
    reason: string;
}): MixHealthMeasurement {
    const { classified, soloActive, audibilityByTrackId, reason } = input;
    const masterLiveAudibility = classified.masterTrack
        ? (audibilityByTrackId.get(classified.masterTrack.id) ?? 'audible')
        : 'audible';
    const unsupportedTracks = classified.unsupportedTracks.map((track) => ({
        track,
        unmeasuredReason: 'unsupported track kind for rendering',
    }));
    const unmeasured: UnmeasuredPart[] = [
        { target: classified.masterTrack?.name ?? 'Master', reason },
        ...classified.contentTracks.map((track) => ({ target: track.name, reason })),
        ...classified.busTracks.map((bus) => ({ target: bus.name, reason })),
        ...unsupportedTracks.map(({ track, unmeasuredReason }) => ({ target: track.name, reason: unmeasuredReason })),
        { target: 'Cross-track frequency masking', reason },
    ];
    const mapStrips = (tracks: readonly Track[]) =>
        tracks.map((track) => ({
            track,
            liveAudibility: audibilityByTrackId.get(track.id) ?? 'audible',
            metrics: null,
            unmeasuredReason: reason,
        }));

    return {
        hasMeasurements: false,
        soloActive,
        range: null,
        truncatedRange: null,
        master: {
            track: classified.masterTrack,
            liveAudibility: masterLiveAudibility,
            metrics: null,
            unmeasuredReason: reason,
        },
        tracks: mapStrips(classified.contentTracks),
        buses: mapStrips(classified.busTracks),
        unsupportedTracks,
        mixBalance: null,
        maskingHotspots: [],
        maskingUnmeasuredReason: reason,
        audibleTrackCountForMasking: 0,
        unmeasured,
    };
}

function recordRemainingTimedOut(
    queue: readonly RenderTargetDescriptor[],
    startIndex: number,
    refusalReasonsByKey: Map<string, string>,
    unmeasured: UnmeasuredPart[]
): void {
    const reason = 'measurement time limit reached';
    for (let index = startIndex; index < queue.length; index++) {
        const item = queue[index]!;
        refusalReasonsByKey.set(targetKey(item), reason);
        unmeasured.push({ target: item.label, reason });
    }
}

async function renderTargetQueue(input: {
    queue: readonly RenderTargetDescriptor[];
    measuredEndBeat: number;
    sourceRevision: string;
    runSignal: AbortSignal;
    callerSignal?: AbortSignal;
    stopReason: () => 'cancelled' | 'timed-out' | null;
    countRender: () => void;
}): Promise<RenderBatchOutcome> {
    const rendered: RenderedEntry[] = [];
    const refusalReasonsByKey = new Map<string, string>();
    const unmeasured: UnmeasuredPart[] = [];
    let soloActive: boolean | null = null;

    for (let index = 0; index < input.queue.length; index++) {
        const item = input.queue[index]!;
        const stop = input.stopReason();
        if (stop === 'cancelled') {
            abortMeasurement(input.callerSignal);
        }
        if (stop === 'timed-out') {
            recordRemainingTimedOut(input.queue, index, refusalReasonsByKey, unmeasured);
            break;
        }

        const outcome = await renderAgentMeasurementScope({
            scope: item.scope,
            startBeat: 0,
            endBeat: input.measuredEndBeat,
            sourceRevision: input.sourceRevision,
            signal: input.runSignal,
            onRenderStart: () => {
                input.countRender();
            },
        });

        if (outcome.status === 'cancelled') {
            if (input.stopReason() === 'timed-out') {
                recordRemainingTimedOut(input.queue, index, refusalReasonsByKey, unmeasured);
                break;
            }
            abortMeasurement(input.callerSignal);
        }
        if (outcome.status === 'refused') {
            if (outcome.code === 'stale-revision') {
                throw createAiRuntimeError(
                    'The project changed while Mix Health was measuring the mix. Run Mix Health again.'
                );
            }
            const reason = REFUSAL_REASONS[outcome.code];
            refusalReasonsByKey.set(targetKey(item), reason);
            unmeasured.push({ target: item.label, reason });
            continue;
        }

        const target = outcome.targets[0];
        if (!target) {
            const reason = 'no audio rendered';
            refusalReasonsByKey.set(targetKey(item), reason);
            unmeasured.push({ target: item.label, reason });
            continue;
        }
        soloActive = outcome.soloActive;
        rendered.push({ descriptor: item, target });
    }

    return { soloActive, rendered, refusalReasonsByKey, unmeasured };
}

/**
 * Renders the master, tracks, and live buses locally via `renderAgentMeasurementScope` and
 * delegates buffer reduction to `analyzeMixHealthBatch`. Rendered `AudioBuffer` references never
 * leave this function or enter caches/stores.
 */
export async function measureMixHealth(input: MeasureMixHealthInput): Promise<MixHealthMeasurement> {
    const classified = classifyTargets(input.tracks);
    const fallback = computeFallbackAudibility(input.tracks);
    const windowResolution = resolveMeasurementWindow(getLastClipEndBeat());

    if (windowResolution.status === 'unmeasured') {
        return buildUnmeasuredSnapshot({
            classified,
            soloActive: fallback.soloActive,
            audibilityByTrackId: fallback.audibilityByTrackId,
            reason: windowResolution.reason,
        });
    }

    const { measuredEndBeat, measuredSeconds, truncatedRange } = windowResolution;
    const queue = buildRenderQueue(classified);
    const sourceRevision = captureProjectRevision();
    const started = beginMeasurementRun({
        planned: { renderJobs: queue.length, analyses: queue.length },
        runSignal: input.signal,
        renderedSeconds: measuredSeconds,
    });
    if (started.status === 'refused') {
        return buildUnmeasuredSnapshot({
            classified,
            soloActive: fallback.soloActive,
            audibilityByTrackId: fallback.audibilityByTrackId,
            reason: started.failure.safeMessage,
        });
    }

    const { run } = started;
    try {
        const batch = await renderTargetQueue({
            queue,
            measuredEndBeat,
            sourceRevision,
            runSignal: run.signal,
            callerSignal: input.signal,
            stopReason: run.stopReason,
            countRender: run.countRender,
        });
        if (run.stopReason() === 'cancelled') {
            abortMeasurement(input.signal);
        }
        return analyzeMixHealthBatch({
            classified,
            fallback,
            batch,
            measuredEndBeat,
            measuredSeconds,
            truncatedRange,
            countAnalysis: run.countAnalysis,
        });
    } finally {
        run.settle();
    }
}
