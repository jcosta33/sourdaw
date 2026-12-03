import { MAX_RECEIVER_TRACE_EVENTS, type AuditionReceiverIntegrity } from './desktopGrandBouleAuditionEvidence.ts';

import type { CDPSession, Page } from 'playwright';

const CATEGORY = 'disabled-by-default-mediastream';
const MAX_TRACE_DURATION_MS = 120_000;
const PROTOCOL_DEADLINE_MS = 4_000;
const TRACE_BUFFER_KIB = 8192;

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

function countReceiverEvent(event: unknown, counts: AuditionReceiverIntegrity): void {
    if (
        typeof event !== 'object' ||
        event === null ||
        !('cat' in event) ||
        event.cat !== CATEGORY ||
        !('name' in event)
    ) {
        return;
    }
    switch (event.name) {
        case 'WebAudioMediaStreamAudioSink::OnData':
            counts.onData++;
            break;
        case 'WebAudioMediaStreamAudioSink::ProvideInput':
            counts.provideInput++;
            break;
        case 'WebAudioMediaStreamAudioSink::OnData FIFO full':
            counts.fifoFull++;
            break;
        case 'WebAudioMediaStreamAudioSink::ProvideInput underrun':
            counts.underruns++;
            break;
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

async function collectReceiverIntegrity(
    session: CDPSession,
    observe: () => Promise<void>,
    report: (integrity: AuditionReceiverIntegrity) => void
): Promise<void> {
    const integrity = emptyIntegrity('unavailable');
    const completion = Promise.withResolvers<unknown>();
    const progress: {
        watched: number;
        malformedBatch: boolean;
        bufferFull: boolean;
        expired: boolean;
        ending?: Promise<Status>;
    } = { watched: 0, malformedBatch: false, bufferFull: false, expired: false };
    const onData = (payload: unknown) => {
        if (typeof payload !== 'object' || payload === null || !('value' in payload) || !Array.isArray(payload.value)) {
            progress.malformedBatch = true;
            return;
        }
        if (progress.bufferFull) {
            return;
        }
        progress.watched += payload.value.length;
        if (progress.watched > MAX_RECEIVER_TRACE_EVENTS) {
            progress.bufferFull = true;
            return;
        }
        for (const event of payload.value) {
            countReceiverEvent(event, integrity);
        }
    };
    const onUsage = (payload: unknown) => {
        if (typeof payload === 'object' && payload !== null && 'percentFull' in payload && payload.percentFull === 1) {
            progress.bufferFull = true;
        }
    };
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
                    includedCategories: [CATEGORY],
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
            await observe();
        } finally {
            clearTimeout(deadline);
            progress.ending ??= finishTrace(session, completion.promise);
            integrity.status = await progress.ending;
            if (progress.expired || progress.malformedBatch) {
                integrity.status = 'incomplete';
            } else if (progress.bufferFull) {
                integrity.status = 'data-loss';
            }
        }
    } finally {
        await detachOnce();
        report(integrity);
    }
}

/** Trace the upstream Chromium FIFO while the exact receive worklet acquires all audition arms. */
export async function observeGrandBouleReceiverIntegrity(
    page: Page,
    observe: () => Promise<void>,
    report: (integrity: AuditionReceiverIntegrity) => void
): Promise<void> {
    const attaching = Promise.resolve().then(() => page.context().newCDPSession(page));
    const attached = await bounded(() => attaching);
    if (attached.status !== 'ok') {
        if (attached.status === 'timeout') {
            // An attach that completed after its deadline still owns a session.
            void attaching.then(
                (late) => bounded(() => late.detach()),
                () => undefined
            );
        }
        report(emptyIntegrity('unavailable'));
        await observe();
        return;
    }
    await collectReceiverIntegrity(attached.value, observe, report);
}
