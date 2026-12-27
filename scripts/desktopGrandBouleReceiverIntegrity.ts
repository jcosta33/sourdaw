import { randomUUID } from 'node:crypto';

import { MAX_RECEIVER_TRACE_EVENTS, type AuditionReceiverIntegrity } from './desktopGrandBouleAuditionEvidence.ts';
import { collectGrandBouleUpstreamTrace, emptyUpstreamTrace, traceRecord } from './desktopGrandBouleUpstreamTrace.ts';

import type { CDPSession, Page } from 'playwright';

const CATEGORY = 'disabled-by-default-mediastream';
const MAX_TRACE_DURATION_MS = 120_000;
const PROTOCOL_DEADLINE_MS = 4_000;
const TRACE_BUFFER_KIB = 8192;
const MAX_RECEIVER_PROCESSES = 32;

type ProtocolTiming = NonNullable<AuditionReceiverIntegrity['protocolTiming']>;
type Status = AuditionReceiverIntegrity['status'];
type Failure = NonNullable<AuditionReceiverIntegrity['reason']>;
type TraceFailure = { status: Exclude<Status, 'complete'>; reason: Failure };

type ProtocolResult<Value> = { status: 'ok'; value: Value } | { status: 'timeout' | 'failed' };

async function bounded<Value>(read: () => Promise<Value>): Promise<ProtocolResult<Value>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            Promise.resolve().then(async () => ({ status: 'ok', value: await read() }) as const),
            new Promise<ProtocolResult<Value>>((resolve) => {
                timer = setTimeout(() => resolve({ status: 'timeout' }), PROTOCOL_DEADLINE_MS);
            }),
        ]);
    } catch {
        return { status: 'failed' };
    } finally {
        clearTimeout(timer);
    }
}

function emptyIntegrity(reason: Failure): AuditionReceiverIntegrity {
    return {
        status: 'unavailable',
        reason,
        events: 0,
        peakBufferUsage: 0,
        onData: 0,
        provideInput: 0,
        fifoFull: 0,
        underruns: 0,
        upstream: emptyUpstreamTrace(),
    };
}

type ReceiverCounter = 'onData' | 'provideInput' | 'fifoFull' | 'underruns';

function receiverCounter(event: Record<string, unknown>): ReceiverCounter | null {
    if (event.cat !== CATEGORY) {
        return null;
    }
    switch (event.name) {
        case 'WebAudioMediaStreamAudioSink::OnData':
            return 'onData';
        case 'WebAudioMediaStreamAudioSink::ProvideInput':
            return 'provideInput';
        case 'WebAudioMediaStreamAudioSink::OnData FIFO full':
            return 'fifoFull';
        case 'WebAudioMediaStreamAudioSink::ProvideInput underrun':
            return 'underruns';
        default:
            return null;
    }
}

const PREMATURE_COMPLETION = Symbol('premature-trace-completion');

async function finishTrace(
    session: CDPSession,
    completion: Promise<unknown>,
    timing: ProtocolTiming
): Promise<TraceFailure | null> {
    const ended = await bounded(async () => {
        timing.endRequestedNodeMs = performance.now();
        await session.send('Tracing.end');
        timing.endAcknowledgedNodeMs = performance.now();
    });
    if (ended.status !== 'ok') {
        return { status: 'incomplete', reason: `end-${ended.status}` };
    }
    const flushed = await bounded(() => completion);
    if (flushed.status !== 'ok') {
        return { status: 'incomplete', reason: 'flush-timeout' };
    }
    if (flushed.value === PREMATURE_COMPLETION) {
        return { status: 'incomplete', reason: 'premature-completion' };
    }
    const payload = traceRecord(flushed.value);
    if (!payload || typeof payload.dataLossOccurred !== 'boolean' || 'stream' in payload) {
        return { status: 'incomplete', reason: 'malformed-completion' };
    }
    return payload.dataLossOccurred ? { status: 'data-loss', reason: 'reported-data-loss' } : null;
}

function collectReceiverTraceData(integrity: AuditionReceiverIntegrity, markerName: string) {
    const upstream = collectGrandBouleUpstreamTrace(markerName);
    // CDP can flush events from multiple processes in any order, including before the marker.
    const receivers = new Map<number, Record<ReceiverCounter, number>>();
    let failure: TraceFailure | null = null;
    const onData = (payload: unknown) => {
        if (typeof payload !== 'object' || payload === null || !('value' in payload) || !Array.isArray(payload.value)) {
            failure ??= { status: 'incomplete', reason: 'malformed-events' };
            return;
        }
        integrity.events = Math.min(MAX_RECEIVER_TRACE_EVENTS + 1, integrity.events + payload.value.length);
        if (integrity.events > MAX_RECEIVER_TRACE_EVENTS) {
            failure = { status: 'data-loss', reason: 'event-limit' };
            return;
        }
        for (const rawEvent of payload.value) {
            const event = traceRecord(rawEvent);
            if (!event) {
                failure ??= { status: 'incomplete', reason: 'malformed-events' };
                continue;
            }
            upstream.record(event);
            const counter = receiverCounter(event);
            if (counter === null) {
                continue;
            }
            const { pid } = event;
            if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
                failure ??= { status: 'incomplete', reason: 'malformed-events' };
                continue;
            }
            let receiver = receivers.get(pid);
            if (!receiver) {
                if (receivers.size === MAX_RECEIVER_PROCESSES) {
                    failure = { status: 'data-loss', reason: 'process-limit' };
                    continue;
                }
                receiver = { onData: 0, provideInput: 0, fifoFull: 0, underruns: 0 };
                receivers.set(pid, receiver);
            }
            receiver[counter]++;
        }
    };
    const onUsage = (payload: unknown) => {
        const usage = traceRecord(payload)?.percentFull;
        if (typeof usage === 'number' && Number.isFinite(usage) && usage >= 0 && usage <= 1) {
            integrity.peakBufferUsage = Math.max(integrity.peakBufferUsage, usage);
            if (usage === 1) {
                failure ??= { status: 'data-loss', reason: 'buffer-full' };
            }
        }
    };
    return {
        onData,
        onUsage,
        finish(protocolFailure: TraceFailure | null, markedRendererMs: number | undefined): void {
            const traceFailure = failure ?? protocolFailure;
            if (traceFailure?.status === 'unavailable') {
                integrity.reason = traceFailure.reason;
                return;
            }
            const result = upstream.finish(traceFailure === null, markedRendererMs);
            integrity.upstream = result.summary;
            const pid = result.summary.rendererClock?.pid;
            if (pid !== undefined) {
                Object.assign(integrity, receivers.get(pid));
            }
            let proofFailure = traceFailure;
            if (!proofFailure && result.failure) {
                proofFailure = { status: 'incomplete', reason: result.failure };
            }
            if (!proofFailure && (integrity.onData === 0 || integrity.provideInput === 0)) {
                proofFailure = { status: 'incomplete', reason: 'receiver-callbacks-missing' };
            }
            integrity.status = proofFailure?.status ?? 'complete';
            integrity.reason = proofFailure?.reason ?? null;
        },
    };
}

function recordProtocolTiming(session: CDPSession) {
    const timing: ProtocolTiming = {
        endRequestedNodeMs: null,
        endAcknowledgedNodeMs: null,
        lastDataBatchNodeMs: null,
        tracingCompleteNodeMs: null,
        detachRequestedNodeMs: null,
        detachAcknowledgedNodeMs: null,
    };
    const noteDataBatch = () => {
        timing.lastDataBatchNodeMs = performance.now();
    };
    const noteCompletion = () => {
        timing.tracingCompleteNodeMs = performance.now();
    };
    session.on('Tracing.dataCollected', noteDataBatch);
    session.once('Tracing.tracingComplete', noteCompletion);
    return {
        timing,
        stopTimingListeners() {
            session.off('Tracing.dataCollected', noteDataBatch);
            session.off('Tracing.tracingComplete', noteCompletion);
        },
    };
}

async function collectReceiverIntegrity(
    session: CDPSession,
    page: Page,
    observe: () => Promise<void>,
    report: (integrity: AuditionReceiverIntegrity) => void
): Promise<void> {
    const integrity = emptyIntegrity('browser-unavailable');
    const markerName = `grand-boule-clock-${randomUUID()}`;
    const traceData = collectReceiverTraceData(integrity, markerName);
    const { onData, onUsage } = traceData;
    let markedRendererMs: number | undefined;
    const completion = Promise.withResolvers<unknown>();
    const progress: { expired: boolean; ending?: Promise<TraceFailure | null> } = { expired: false };
    let failure: TraceFailure | null = null;
    const { timing, stopTimingListeners } = recordProtocolTiming(session);
    const onComplete = (payload: unknown) => completion.resolve(progress.ending ? payload : PREMATURE_COMPLETION);
    session.on('Tracing.dataCollected', onData);
    session.on('Tracing.bufferUsage', onUsage);
    session.once('Tracing.tracingComplete', onComplete);
    const detach = async () => {
        session.off('Tracing.dataCollected', onData);
        session.off('Tracing.bufferUsage', onUsage);
        session.off('Tracing.tracingComplete', onComplete);
        // Keep only the timestamp listeners until detach settles or reaches its deadline.
        const detached = await bounded(async () => {
            timing.detachRequestedNodeMs = performance.now();
            await session.detach();
            timing.detachAcknowledgedNodeMs = performance.now();
        });
        stopTimingListeners();
        if (detached.status !== 'ok') {
            failure ??= { status: 'incomplete', reason: `detach-${detached.status}` };
        }
    };

    let detaching: Promise<void> | undefined;
    const detachOnce = () => {
        detaching ??= detach();
        return detaching;
    };
    const finishExpiredTrace = async () => {
        try {
            return await finishTrace(session, completion.promise, timing);
        } finally {
            await detachOnce();
        }
    };

    try {
        const started = await bounded(() =>
            session.send('Tracing.start', {
                transferMode: 'ReportEvents',
                bufferUsageReportingInterval: 1000,
                traceConfig: {
                    recordMode: 'recordUntilFull',
                    traceBufferSizeInKb: TRACE_BUFFER_KIB,
                    includedCategories: [CATEGORY, 'audio', 'blink.user_timing'],
                    excludedCategories: ['*'],
                },
            })
        );
        if (started.status !== 'ok') {
            failure = { status: 'unavailable', reason: `start-${started.status}` };
            await detachOnce();
            await observe();
            return;
        }
        const deadline = setTimeout(() => {
            progress.expired = true;
            progress.ending = finishExpiredTrace();
        }, MAX_TRACE_DURATION_MS);
        try {
            const marked = await bounded(() =>
                page.evaluate((name) => {
                    // An explicit integer timestamp survives both Chromium serializers exactly.
                    const { startTime } = performance.mark(name, { startTime: Math.floor(performance.now()) });
                    performance.clearMarks(name);
                    return startTime;
                }, markerName)
            );
            if (marked.status === 'ok') {
                markedRendererMs = marked.value;
            } else {
                failure = { status: 'incomplete', reason: `marker-evaluation-${marked.status}` };
            }
            await observe();
        } finally {
            clearTimeout(deadline);
            progress.ending ??= finishTrace(session, completion.promise, timing);
            const finished = await progress.ending;
            failure = progress.expired ? { status: 'incomplete', reason: 'duration-expired' } : (finished ?? failure);
        }
    } finally {
        await detachOnce();
        traceData.finish(failure, markedRendererMs);
        if (integrity.status !== 'complete') {
            // A timed-out CDP request can still settle after the receipt is reported.
            integrity.protocolTiming = structuredClone(timing);
        }
        report(integrity);
    }
}

async function attachTrace(attach: () => Promise<CDPSession>): Promise<ProtocolResult<CDPSession>> {
    const attaching = Promise.resolve().then(attach);
    const attached = await bounded(() => attaching);
    if (attached.status === 'timeout') {
        // An attach that completed after its deadline still owns a session.
        void attaching.then(
            (late) => bounded(() => late.detach()),
            () => undefined
        );
    }
    return attached;
}

/** Trace one audition arm and bind the receiver FIFO callbacks to its marked renderer. */
export async function observeGrandBouleReceiverIntegrity(
    page: Page,
    observe: () => Promise<void>,
    report: (integrity: AuditionReceiverIntegrity) => void
): Promise<void> {
    const browser = page.context().browser();
    const attached = browser && (await attachTrace(() => browser.newBrowserCDPSession()));
    if (attached?.status === 'ok') {
        await collectReceiverIntegrity(attached.value, page, observe, report);
        return;
    }
    report(emptyIntegrity(attached ? `attach-${attached.status}` : 'browser-unavailable'));
    await observe();
}
