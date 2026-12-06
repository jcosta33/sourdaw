type Location = { pid: number; tid: number; traceUs: number };
type CaptureSpan = Location & { endUs: number };
type Fault = Location &
    (
        | { kind: 'capture-render-error' }
        | { kind: 'glitch'; source: 'capture-callback' | 'unknown'; durationUs: number | null; count: number | null }
    );

export type UpstreamAudioTrace = {
    status: 'complete' | 'incomplete' | 'unavailable';
    rendererClock: (Location & { rendererMs: number }) | null;
    captureCallbacks: number;
    captureBlockSizes: { frames: number; callbacks: number }[];
    captureBlockSizesOmitted: number;
    faultCount: number;
    faults: Fault[];
};
type UpstreamTraceFailure =
    'marker-missing' | 'marker-invalid' | 'upstream-events-invalid' | 'capture-callbacks-missing';

const MAX_FAULT_ROWS = 64;
const MAX_BLOCK_SIZES = 16;
const MAX_CAPTURE_THREADS = 32;
const CAPTURE_CALLBACK = 'AUAudioInputStream::Provide';

export function emptyUpstreamTrace(): UpstreamAudioTrace {
    return {
        status: 'unavailable',
        rendererClock: null,
        captureCallbacks: 0,
        captureBlockSizes: [],
        captureBlockSizesOmitted: 0,
        faultCount: 0,
        faults: [],
    };
}

export function traceRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function positiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function nonnegativeFinite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function eventLocation(event: Record<string, unknown>): Location | null {
    const { pid, tid, ts } = event;
    return positiveInteger(pid) && positiveInteger(tid) && nonnegativeFinite(ts) ? { pid, tid, traceUs: ts } : null;
}

function withinCallback(fault: Location, span: CaptureSpan): boolean {
    return (
        fault.pid === span.pid && fault.tid === span.tid && fault.traceUs >= span.traceUs && fault.traceUs < span.endUs
    );
}

function recordCaptureCallback(
    summary: UpstreamAudioTrace,
    lastCallback: Map<string, CaptureSpan>,
    thread: string,
    location: Location,
    event: Record<string, unknown>,
    frames: unknown
): void {
    summary.captureCallbacks++;
    const knownSize = summary.captureBlockSizes.find((entry) => entry.frames === frames);
    if (knownSize) {
        knownSize.callbacks++;
    } else if (positiveInteger(frames) && summary.captureBlockSizes.length < MAX_BLOCK_SIZES) {
        summary.captureBlockSizes.push({ frames, callbacks: 1 });
    } else {
        summary.captureBlockSizesOmitted++;
    }
    // A complete callback span with matching process and thread can witness provenance.
    // Without a span, a generic Glitch! keeps its unknown source.
    if (event.ph !== 'X' || !nonnegativeFinite(event.dur)) {
        return;
    }
    const span = { ...location, endUs: location.traceUs + event.dur };
    if (lastCallback.has(thread) || lastCallback.size < MAX_CAPTURE_THREADS) {
        lastCallback.set(thread, span);
    }
    for (const fault of summary.faults) {
        if (fault.kind === 'glitch' && fault.source === 'unknown' && withinCallback(fault, span)) {
            fault.source = 'capture-callback';
        }
    }
}

function recordAudioFault(
    summary: UpstreamAudioTrace,
    span: CaptureSpan | undefined,
    location: Location,
    name: 'Glitch!' | 'AudioUnitRender error',
    args: Record<string, unknown> | null
): void {
    summary.faultCount++;
    if (summary.faults.length === MAX_FAULT_ROWS) {
        return;
    }
    if (name === 'AudioUnitRender error') {
        summary.faults.push({ ...location, kind: 'capture-render-error' });
        return;
    }
    const durationUs = args?.['glitch duration'];
    const count = args?.['glitch count'];
    summary.faults.push({
        ...location,
        kind: 'glitch',
        source: span && withinCallback(location, span) ? 'capture-callback' : 'unknown',
        durationUs: nonnegativeFinite(durationUs) ? durationUs : null,
        count: positiveInteger(count) ? count : null,
    });
}

export function collectGrandBouleUpstreamTrace(markerName: string) {
    const summary = emptyUpstreamTrace();
    const lastCallback = new Map<string, CaptureSpan>();
    let markers = 0;
    let malformed = false;
    return {
        record(event: Record<string, unknown>): void {
            if (event.cat === 'blink.user_timing' && event.name === markerName) {
                markers++;
                const location = eventLocation(event);
                const rendererMs = traceRecord(traceRecord(event.args)?.data)?.startTime;
                if (markers === 1 && event.ph === 'I' && location && nonnegativeFinite(rendererMs)) {
                    summary.rendererClock = { ...location, rendererMs };
                }
                return;
            }
            if (
                event.cat !== 'audio' ||
                (event.name !== CAPTURE_CALLBACK && event.name !== 'Glitch!' && event.name !== 'AudioUnitRender error')
            ) {
                return;
            }
            if (event.name === CAPTURE_CALLBACK && event.ph !== 'X' && event.ph !== 'B') {
                return;
            }
            const location = eventLocation(event);
            if (!location) {
                malformed = true;
                return;
            }
            const args = traceRecord(event.args);
            const thread = `${location.pid}:${location.tid}`;

            if (event.name === CAPTURE_CALLBACK) {
                recordCaptureCallback(summary, lastCallback, thread, location, event, args?.number_of_frames);
            } else {
                recordAudioFault(summary, lastCallback.get(thread), location, event.name, args);
            }
        },
        finish(
            complete: boolean,
            markedRendererMs: number | undefined
        ): { summary: UpstreamAudioTrace; failure: UpstreamTraceFailure | null } {
            const traceRendererMs = summary.rendererClock?.rendererMs;
            if (
                markers !== 1 ||
                traceRendererMs === undefined ||
                !Number.isSafeInteger(traceRendererMs) ||
                traceRendererMs < 0 ||
                traceRendererMs !== markedRendererMs
            ) {
                summary.rendererClock = null;
            }
            let failure: UpstreamTraceFailure | null = null;
            if (markers === 0) {
                failure = 'marker-missing';
            } else if (!summary.rendererClock) {
                failure = 'marker-invalid';
            } else if (malformed) {
                failure = 'upstream-events-invalid';
            } else if (summary.captureCallbacks === 0) {
                failure = 'capture-callbacks-missing';
            }
            summary.status = complete && !failure ? 'complete' : 'incomplete';
            return { summary, failure };
        },
    };
}
