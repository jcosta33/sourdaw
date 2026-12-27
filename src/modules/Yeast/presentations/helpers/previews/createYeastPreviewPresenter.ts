import { YEAST_PREVIEW_CAPACITY } from '../../../models/YeastPreviewSnapshot';

import type {
    YeastPreviewEvent,
    YeastPreviewProcessorProvenance,
    YeastPreviewSnapshot,
} from '../../../models/YeastPreviewSnapshot';
import type {
    DenseRenderer,
    YeastPreviewFeedback,
    YeastPreviewProcessorActivity,
    YeastPreviewRenderModel,
} from './YeastPreviewTypes';

type PresenterDependencies = {
    renderer: DenseRenderer<YeastPreviewRenderModel>;
    requestFrame: (callback: FrameRequestCallback) => number;
    cancelFrame: (handle: number) => void;
    setTimer: (callback: () => void, delayMs: number) => number;
    clearTimer: (handle: number) => void;
    now: () => number;
    readPlayheadBeat: () => number;
    onFeedback: (feedback: YeastPreviewFeedback) => void;
};

type YeastPreviewPresenter = {
    acceptSnapshot(snapshot: YeastPreviewSnapshot, sampledAt?: number): void;
    resetForScope(): void;
    beginProcessorRevision(revision: number): void;
    acknowledgeProcessorRevision(revision: number, captureEpoch: number): void;
    updateView(input: { lookaheadBeats?: number }): void;
    resize(width: number, height: number): void;
    dispose(): void;
};

const SILENCE_THRESHOLD_MS = 500;
const LATENCY_SAMPLE_CAPACITY = 64;

function isNewerCaptureEpoch(candidate: number, current: number): boolean {
    if (!Number.isSafeInteger(candidate) || candidate < 1) {
        return false;
    }
    // The tap shares its epoch counter across routes and wraps it back to 1.
    const difference = candidate - current;
    const forwardDistance = difference < 0 ? difference + Number.MAX_SAFE_INTEGER : difference;
    return forwardDistance > 0 && forwardDistance <= Math.floor(Number.MAX_SAFE_INTEGER / 2);
}

function percentile95(values: readonly number[]): number | null {
    if (values.length === 0) {
        return null;
    }
    const sorted = values.toSorted((alpha, beta) => alpha - beta);
    const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
    return sorted[index] ?? null;
}

function isExpired(event: YeastPreviewEvent, playheadBeat: number, lookaheadBeats: number): boolean {
    const retentionStart = playheadBeat - lookaheadBeats;
    if (!event.realized) {
        return event.beatTime <= retentionStart;
    }
    return event.beatTime + Math.max(0, event.durationBeats) <= retentionStart;
}

function createProcessorActivity(
    provenance: readonly YeastPreviewProcessorProvenance[]
): YeastPreviewProcessorActivity[] {
    return provenance.map((entry) => {
        let status: YeastPreviewProcessorActivity['status'] = 'enabled';
        if (entry.failed) {
            status = 'failed';
        } else if (entry.bypassed) {
            status = 'bypassed';
        } else if (entry.eventCount > 0) {
            status = 'active';
        }
        return { processorId: entry.processorId, eventCount: entry.eventCount, status };
    });
}

export function createYeastPreviewSummary(events: readonly YeastPreviewEvent[]): string {
    const eventLabel = events.length === 1 ? 'event' : 'events';
    if (events.length === 0) {
        return '0 upcoming events';
    }
    const pitches = events.map((event) => event.pitch);
    const minimumPitch = Math.min(...pitches);
    const maximumPitch = Math.max(...pitches);
    const bypassed = events.filter((event) => event.bypassed).length;
    const unrealized = events.filter((event) => !event.realized).length;
    const nonDeterministic = events.filter((event) => event.probability === null).length;
    const details = [`pitches ${minimumPitch} to ${maximumPitch}`];
    if (bypassed > 0) {
        details.push(`${bypassed} bypassed`);
    }
    if (unrealized > 0) {
        details.push(`${unrealized} unrealized`);
    }
    if (nonDeterministic > 0) {
        details.push(`${nonDeterministic} non-deterministic`);
    }
    return `${events.length} upcoming ${eventLabel}; ${details.join('; ')}`;
}

type PresenterState = {
    deps: PresenterDependencies;
    events: Map<number, YeastPreviewEvent>;
    latencySamples: number[];
    processorActivity: YeastPreviewProcessorActivity[];
    width: number;
    height: number;
    lookaheadBeats: number;
    frameHandle: number | null;
    silenceTimer: number | null;
    latestSampleAt: number | null;
    lastActivityAt: number | null;
    sampleRevision: number;
    renderedSampleRevision: number;
    hasSample: boolean;
    droppedEvents: number;
    droppedFrames: number;
    droppedVisualEvents: number;
    latestProcessorRevision: number;
    pendingProcessorRevision: number | null;
    expectedCaptureEpoch: number | null;
    snapshotsSuspended: boolean;
    disposed: boolean;
};

function cancelPendingFrame(state: PresenterState): void {
    if (state.frameHandle === null) {
        return;
    }
    state.deps.cancelFrame(state.frameHandle);
    state.frameHandle = null;
}

function clearProjectionState(state: PresenterState, resetDropMetrics: boolean): void {
    state.events.clear();
    state.latencySamples.length = 0;
    state.processorActivity = [];
    state.latestSampleAt = null;
    state.lastActivityAt = null;
    state.sampleRevision = 0;
    state.renderedSampleRevision = -1;
    state.hasSample = false;
    if (state.silenceTimer !== null) {
        state.deps.clearTimer(state.silenceTimer);
        state.silenceTimer = null;
    }
    if (!resetDropMetrics) {
        return;
    }
    state.droppedEvents = 0;
    state.droppedFrames = 0;
    state.droppedVisualEvents = 0;
}

function publishBlankFrame(state: PresenterState): void {
    const playheadBeat = state.deps.readPlayheadBeat();
    state.deps.renderer.render({
        events: [],
        playheadBeat,
        lookaheadBeats: state.lookaheadBeats,
        width: state.width,
        height: state.height,
    });
    state.deps.onFeedback({
        hasSample: false,
        active: false,
        latencyP95Ms: null,
        visibleEvents: 0,
        droppedEvents: state.droppedEvents,
        droppedFrames: state.droppedFrames,
        droppedVisualEvents: state.droppedVisualEvents,
        processorActivity: [],
        summary: createYeastPreviewSummary([]),
        soundingPitches: [],
    });
}

function pruneExpired(state: PresenterState, playheadBeat: number): void {
    for (const [eventId, event] of state.events) {
        if (isExpired(event, playheadBeat, state.lookaheadBeats)) {
            state.events.delete(eventId);
        }
    }
}

function isSounding(event: YeastPreviewEvent, playheadBeat: number): boolean {
    return (
        event.realized &&
        event.beatTime <= playheadBeat &&
        event.beatTime + Math.max(0, event.durationBeats) > playheadBeat
    );
}

function currentSoundingPitches(state: PresenterState, playheadBeat: number): number[] {
    const pitches: number[] = [];
    for (const event of state.events.values()) {
        if (isSounding(event, playheadBeat)) {
            pitches.push(event.pitch);
        }
    }
    return pitches;
}

function isVisible(event: YeastPreviewEvent, playheadBeat: number, lookaheadEnd: number): boolean {
    if (event.beatTime > lookaheadEnd) {
        return false;
    }
    if (!event.realized) {
        return event.beatTime > playheadBeat;
    }
    return event.beatTime + Math.max(0, event.durationBeats) > playheadBeat;
}

function currentVisibleEvents(state: PresenterState, playheadBeat: number): YeastPreviewEvent[] {
    const lookaheadEnd = playheadBeat + state.lookaheadBeats;
    const visible: YeastPreviewEvent[] = [];
    for (const event of state.events.values()) {
        if (isVisible(event, playheadBeat, lookaheadEnd)) {
            visible.push(event);
        }
    }
    return visible;
}

function publishFrame(state: PresenterState, frameAt: number): void {
    state.frameHandle = null;
    const playheadBeat = state.deps.readPlayheadBeat();
    pruneExpired(state, playheadBeat);
    const renderEvents = [...state.events.values()];
    state.deps.renderer.render({
        events: renderEvents,
        playheadBeat,
        lookaheadBeats: state.lookaheadBeats,
        width: state.width,
        height: state.height,
    });

    if (state.latestSampleAt !== null && state.renderedSampleRevision !== state.sampleRevision) {
        state.latencySamples.push(Math.max(0, frameAt - state.latestSampleAt));
        if (state.latencySamples.length > LATENCY_SAMPLE_CAPACITY) {
            state.latencySamples.shift();
        }
        state.renderedSampleRevision = state.sampleRevision;
    }

    const visibleEvents = currentVisibleEvents(state, playheadBeat);
    const active = state.lastActivityAt !== null && frameAt - state.lastActivityAt < SILENCE_THRESHOLD_MS;
    const effectiveProcessorActivity = state.processorActivity.map((entry) => {
        if (active || entry.status !== 'active') {
            return entry;
        }
        return { ...entry, status: 'enabled' as const };
    });
    state.deps.onFeedback({
        hasSample: state.hasSample,
        active,
        latencyP95Ms: percentile95(state.latencySamples),
        visibleEvents: visibleEvents.length,
        droppedEvents: state.droppedEvents,
        droppedFrames: state.droppedFrames,
        droppedVisualEvents: state.droppedVisualEvents,
        processorActivity: effectiveProcessorActivity,
        summary: createYeastPreviewSummary(visibleEvents),
        soundingPitches: currentSoundingPitches(state, playheadBeat),
    });
}

function scheduleFrame(state: PresenterState, countPendingAsDropped = true): void {
    if (state.disposed) {
        return;
    }
    if (state.frameHandle !== null) {
        if (countPendingAsDropped) {
            state.droppedFrames += 1;
        }
        return;
    }
    state.frameHandle = state.deps.requestFrame((timestamp) => publishFrame(state, timestamp));
}

function scheduleSilenceFrame(state: PresenterState, sampledAt: number): void {
    if (state.silenceTimer !== null) {
        state.deps.clearTimer(state.silenceTimer);
    }
    const delay = Math.max(0, sampledAt + SILENCE_THRESHOLD_MS - state.deps.now());
    state.silenceTimer = state.deps.setTimer(() => {
        state.silenceTimer = null;
        scheduleFrame(state, false);
    }, delay);
}

function admitSnapshot(state: PresenterState, snapshot: YeastPreviewSnapshot): boolean {
    if (state.disposed) {
        return false;
    }
    if (state.snapshotsSuspended) {
        return false;
    }
    if (state.expectedCaptureEpoch !== null && snapshot.captureEpoch !== state.expectedCaptureEpoch) {
        // Transport can reset the subscribed capture after a processor revision has been acknowledged.
        if (!snapshot.reset || !isNewerCaptureEpoch(snapshot.captureEpoch, state.expectedCaptureEpoch)) {
            return false;
        }
        state.expectedCaptureEpoch = snapshot.captureEpoch;
    }
    return true;
}

function snapshotHasActivity(snapshot: YeastPreviewSnapshot): boolean {
    return (
        snapshot.provenance.some((entry) => !entry.bypassed && !entry.failed && entry.eventCount > 0) ||
        (snapshot.provenance.length === 0 && snapshot.events.some((event) => !event.bypassed && !event.failed))
    );
}

function acceptSnapshot(state: PresenterState, snapshot: YeastPreviewSnapshot, sampledAt = state.deps.now()): void {
    if (!admitSnapshot(state, snapshot)) {
        return;
    }
    state.hasSample = true;
    state.latestSampleAt = sampledAt;
    state.sampleRevision += 1;
    state.droppedEvents += snapshot.droppedEvents;
    state.processorActivity = createProcessorActivity(snapshot.provenance);
    if (snapshot.reset) {
        state.events.clear();
    }

    const playheadBeat = state.deps.readPlayheadBeat();
    pruneExpired(state, playheadBeat);
    for (const event of snapshot.events) {
        if (!state.events.has(event.eventId) && state.events.size === YEAST_PREVIEW_CAPACITY) {
            state.droppedVisualEvents += 1;
            continue;
        }
        state.events.set(event.eventId, event);
    }
    if (snapshotHasActivity(snapshot)) {
        state.lastActivityAt = sampledAt;
        scheduleSilenceFrame(state, sampledAt);
    }
    scheduleFrame(state);
}

function resetForScope(state: PresenterState): void {
    if (state.disposed) {
        return;
    }
    cancelPendingFrame(state);
    clearProjectionState(state, true);
    state.latestProcessorRevision = 0;
    state.pendingProcessorRevision = null;
    state.expectedCaptureEpoch = null;
    state.snapshotsSuspended = false;
    publishBlankFrame(state);
}

function beginProcessorRevision(state: PresenterState, revision: number): void {
    if (
        state.disposed ||
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        revision === state.latestProcessorRevision
    ) {
        return;
    }
    state.latestProcessorRevision = revision;
    state.pendingProcessorRevision = revision;
    state.snapshotsSuspended = true;
    state.expectedCaptureEpoch = null;
    clearProjectionState(state, false);
    scheduleFrame(state, false);
}

function acknowledgeProcessorRevision(state: PresenterState, revision: number, captureEpoch: number): void {
    if (
        state.disposed ||
        revision !== state.pendingProcessorRevision ||
        !Number.isSafeInteger(captureEpoch) ||
        captureEpoch < 1
    ) {
        return;
    }
    state.pendingProcessorRevision = null;
    state.expectedCaptureEpoch = captureEpoch;
    state.snapshotsSuspended = false;
}

function updateView(state: PresenterState, input: { lookaheadBeats?: number }): void {
    if (input.lookaheadBeats !== undefined) {
        state.lookaheadBeats = Math.max(0.25, Math.min(64, input.lookaheadBeats));
    }
    scheduleFrame(state, false);
}

function resize(state: PresenterState, nextWidth: number, nextHeight: number): void {
    state.width = Math.max(1, nextWidth);
    state.height = Math.max(1, nextHeight);
    state.deps.renderer.resize(state.width, state.height);
    scheduleFrame(state, false);
}

function dispose(state: PresenterState): void {
    state.disposed = true;
    cancelPendingFrame(state);
    if (state.silenceTimer !== null) {
        state.deps.clearTimer(state.silenceTimer);
        state.silenceTimer = null;
    }
    state.events.clear();
    state.deps.renderer.dispose();
}

export function createYeastPreviewPresenter(deps: PresenterDependencies): YeastPreviewPresenter {
    const state: PresenterState = {
        deps,
        events: new Map(),
        latencySamples: [],
        processorActivity: [],
        width: 640,
        height: 112,
        lookaheadBeats: 4,
        frameHandle: null,
        silenceTimer: null,
        latestSampleAt: null,
        lastActivityAt: null,
        sampleRevision: 0,
        renderedSampleRevision: -1,
        hasSample: false,
        droppedEvents: 0,
        droppedFrames: 0,
        droppedVisualEvents: 0,
        latestProcessorRevision: 0,
        pendingProcessorRevision: null,
        expectedCaptureEpoch: null,
        snapshotsSuspended: false,
        disposed: false,
    };
    return {
        acceptSnapshot: (snapshot, sampledAt) => acceptSnapshot(state, snapshot, sampledAt),
        resetForScope: () => resetForScope(state),
        beginProcessorRevision: (revision) => beginProcessorRevision(state, revision),
        acknowledgeProcessorRevision: (revision, captureEpoch) =>
            acknowledgeProcessorRevision(state, revision, captureEpoch),
        updateView: (input) => updateView(state, input),
        resize: (width, height) => resize(state, width, height),
        dispose: () => dispose(state),
    };
}
