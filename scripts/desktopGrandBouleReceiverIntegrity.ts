import { randomUUID } from 'node:crypto';

import { MAX_RECEIVER_TRACE_EVENTS, type AuditionReceiverIntegrity } from './desktopGrandBouleAuditionEvidence.ts';
import { collectGrandBouleUpstreamTrace, emptyUpstreamTrace, traceRecord } from './desktopGrandBouleUpstreamTrace.ts';

import type { CDPSession, Page } from 'playwright';

const CATEGORY = 'disabled-by-default-mediastream';
const MAX_TRACE_DURATION_MS = 120_000;
const PROTOCOL_DEADLINE_MS = 4_000;
const TRACE_BUFFER_KIB = 8192;
const MAX_RECEIVER_PROCESSES = 32;

type Status = AuditionReceiverIntegrity['status'];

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

function emptyIntegrity(status: Status): AuditionReceiverIntegrity {
    return { status, onData: 0, provideInput: 0, fifoFull: 0, underruns: 0 };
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

async function finishTrace(session: CDPSession, completion: Promise<unknown>): Promise<Status> {
    const ended = await bounded(() => session.send('Tracing.end'));
    if (ended.status !== 'ok') {
        return 'incomplete';
    }
    const flushed = await bounded(() => completion);
    if (flushed.status !== 'ok') {
        return 'incomplete';
    }
    const payload = flushed.value;
    if (typeof payload !== 'object' || payload === null || !('dataLossOccurred' in payload) || 'stream' in payload) {
        return 'incomplete';
    }
    if (payload.dataLossOccurred === true) {
        return 'data-loss';
    }
    return payload.dataLossOccurred === false ? 'complete' : 'incomplete';
}

function collectReceiverTraceData(integrity: AuditionReceiverIntegrity, markerName: string | undefined) {
    const upstream = markerName === undefined ? null : collectGrandBouleUpstreamTrace(markerName);
    // CDP can flush events from multiple processes in any order, including before the marker.
    const receivers = new Map<number, Record<ReceiverCounter, number>>();
    const data = { watched: 0, malformedBatch: false, bufferFull: false };
    const onData = (payload: unknown) => {
        if (typeof payload !== 'object' || payload === null || !('value' in payload) || !Array.isArray(payload.value)) {
            data.malformedBatch = true;
            return;
        }
        if (data.bufferFull) {
            return;
        }
        data.watched += payload.value.length;
        if (data.watched > MAX_RECEIVER_TRACE_EVENTS) {
            data.bufferFull = true;
            return;
        }
        for (const rawEvent of payload.value) {
            const event = traceRecord(rawEvent);
            if (!event) {
                continue;
            }
            upstream?.record(event);
            const counter = receiverCounter(event);
            if (counter === null) {
                continue;
            }
            if (!upstream) {
                integrity[counter]++;
                continue;
            }
            const { pid } = event;
            if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
                data.malformedBatch = true;
                continue;
            }
            let receiver = receivers.get(pid);
            if (!receiver) {
                if (receivers.size === MAX_RECEIVER_PROCESSES) {
                    data.bufferFull = true;
                    return;
                }
                receiver = { onData: 0, provideInput: 0, fifoFull: 0, underruns: 0 };
                receivers.set(pid, receiver);
            }
            receiver[counter]++;
        }
    };
    const onUsage = (payload: unknown) => {
        if (typeof payload === 'object' && payload !== null && 'percentFull' in payload && payload.percentFull === 1) {
            data.bufferFull = true;
        }
    };
    return {
        onData,
        onUsage,
        status(finished: Status, expired: boolean): Status {
            if (expired || data.malformedBatch) {
                return 'incomplete';
            }
            return data.bufferFull ? 'data-loss' : finished;
        },
        finish(markedRendererMs: number | undefined): void {
            integrity.upstream =
                upstream?.finish(integrity.status === 'complete', markedRendererMs) ?? emptyUpstreamTrace();
            if (!upstream) {
                return;
            }
            const pid = integrity.upstream.rendererClock?.pid;
            if (pid !== undefined) {
                Object.assign(integrity, receivers.get(pid));
            } else if (integrity.status === 'complete') {
                integrity.status = 'incomplete';
            }
        },
    };
}

async function collectReceiverIntegrity(
    session: CDPSession,
    scope: { page: Page; markerName: string } | null,
    observe: () => Promise<void>,
    report: (integrity: AuditionReceiverIntegrity) => void
): Promise<void> {
    const integrity = emptyIntegrity('unavailable');
    const traceData = collectReceiverTraceData(integrity, scope?.markerName);
    const { onData, onUsage } = traceData;
    let markedRendererMs: number | undefined;
    const completion = Promise.withResolvers<unknown>();
    const progress: { expired: boolean; ending?: Promise<Status> } = { expired: false };
    const onComplete = (payload: unknown) => completion.resolve(progress.ending ? payload : undefined);
    session.on('Tracing.dataCollected', onData);
    session.on('Tracing.bufferUsage', onUsage);
    session.once('Tracing.tracingComplete', onComplete);
    const detach = async () => {
        session.off('Tracing.dataCollected', onData);
        session.off('Tracing.bufferUsage', onUsage);
        session.off('Tracing.tracingComplete', onComplete);
        const detached = await bounded(() => session.detach());
        if (detached.status !== 'ok' && integrity.status === 'complete') {
            integrity.status = 'incomplete';
        }
    };

    let detaching: Promise<void> | undefined;
    const detachOnce = () => {
        detaching ??= detach();
        return detaching;
    };
    const finishExpiredTrace = async () => {
        try {
            return await finishTrace(session, completion.promise);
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
                    includedCategories: scope ? [CATEGORY, 'audio', 'blink.user_timing'] : [CATEGORY],
                    excludedCategories: ['*'],
                },
            })
        );
        if (started.status !== 'ok') {
            await detachOnce();
            await observe();
            return;
        }
        const deadline = setTimeout(() => {
            progress.expired = true;
            progress.ending = finishExpiredTrace();
        }, MAX_TRACE_DURATION_MS);
        try {
            if (scope) {
                const marked = await bounded(() =>
                    scope.page.evaluate((name) => {
                        // An explicit integer timestamp survives both Chromium serializers exactly.
                        const { startTime } = performance.mark(name, { startTime: Math.floor(performance.now()) });
                        performance.clearMarks(name);
                        return startTime;
                    }, scope.markerName)
                );
                if (marked.status === 'ok') {
                    markedRendererMs = marked.value;
                }
            }
            await observe();
        } finally {
            clearTimeout(deadline);
            progress.ending ??= finishTrace(session, completion.promise);
            integrity.status = traceData.status(await progress.ending, progress.expired);
        }
    } finally {
        await detachOnce();
        traceData.finish(markedRendererMs);
        report(integrity);
    }
}

async function attachTrace(attach: () => Promise<CDPSession>): Promise<CDPSession | null> {
    const attaching = Promise.resolve().then(attach);
    const attached = await bounded(() => attaching);
    if (attached.status === 'ok') {
        return attached.value;
    }
    if (attached.status === 'timeout') {
        // An attach that completed after its deadline still owns a session.
        void attaching.then(
            (late) => bounded(() => late.detach()),
            () => undefined
        );
    }
    return null;
}

/** Trace the exact receiver FIFO and browser capture callbacks in one recording. */
export async function observeGrandBouleReceiverIntegrity(
    page: Page,
    observe: () => Promise<void>,
    report: (integrity: AuditionReceiverIntegrity) => void
): Promise<void> {
    const context = page.context();
    const browser = context.browser();
    const browserSession = browser && (await attachTrace(() => browser.newBrowserCDPSession()));
    if (browserSession) {
        await collectReceiverIntegrity(
            browserSession,
            { page, markerName: `grand-boule-clock-${randomUUID()}` },
            observe,
            report
        );
        return;
    }
    const pageSession = await attachTrace(() => context.newCDPSession(page));
    if (pageSession) {
        await collectReceiverIntegrity(pageSession, null, observe, report);
        return;
    }
    report({ ...emptyIntegrity('unavailable'), upstream: emptyUpstreamTrace() });
    await observe();
}
