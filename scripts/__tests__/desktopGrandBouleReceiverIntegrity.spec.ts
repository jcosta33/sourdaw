// @vitest-environment node
import { EventEmitter } from 'node:events';

import { type Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { observeGrandBouleReceiverIntegrity } from '../desktopGrandBouleReceiverIntegrity.ts';

function receiverTrace() {
    const endRequested = Promise.withResolvers<void>();
    const endAcknowledged = Promise.withResolvers<void>();
    const detachRequested = Promise.withResolvers<void>();
    const detachAcknowledged = Promise.withResolvers<void>();
    const session = Object.assign(new EventEmitter(), {
        async send(method: string) {
            if (method === 'Tracing.end') {
                endRequested.resolve();
                await endAcknowledged.promise;
            }
        },
        detach: vi.fn(async () => {
            detachRequested.resolve();
            await detachAcknowledged.promise;
        }),
    });
    const page = {
        context: () => ({ browser: () => ({ newBrowserCDPSession: async () => session }) }),
        evaluate: async () => 0,
    } as unknown as Page;
    const report = vi.fn<Parameters<typeof observeGrandBouleReceiverIntegrity>[2]>();
    const observe = vi.fn(async () => {});
    const outcome = observeGrandBouleReceiverIntegrity(page, observe, report);
    return { session, endRequested, endAcknowledged, detachRequested, detachAcknowledged, observe, report, outcome };
}

afterEach(() => {
    vi.useRealTimers();
});

describe('Grand Boule receiver trace protocol timing', () => {
    it('keeps a successful observation and distinguishes an unacknowledged end request', async () => {
        vi.useFakeTimers();
        const trace = receiverTrace();
        await trace.endRequested.promise;
        await vi.advanceTimersByTimeAsync(3999);
        expect(trace.session.detach).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await trace.detachRequested.promise;
        await vi.advanceTimersByTimeAsync(1);
        trace.detachAcknowledged.resolve();
        await trace.outcome;

        // A protocol operation that resolves after the receipt cannot amend the recorded window.
        trace.endAcknowledged.resolve();
        trace.session.emit('Tracing.tracingComplete', { dataLossOccurred: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(trace.observe).toHaveBeenCalledExactlyOnceWith();
        expect(trace.report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'incomplete',
                reason: 'end-timeout',
                protocolTiming: {
                    endRequestedNodeMs: 0,
                    endAcknowledgedNodeMs: null,
                    lastDataBatchNodeMs: null,
                    tracingCompleteNodeMs: null,
                    detachRequestedNodeMs: 4000,
                    detachAcknowledgedNodeMs: 4001,
                },
            })
        );
    });

    it('records an acknowledged end and unobserved completion after successful observation', async () => {
        vi.useFakeTimers();
        const trace = receiverTrace();
        await trace.endRequested.promise;
        await vi.advanceTimersByTimeAsync(10);
        trace.endAcknowledged.resolve();
        await vi.advanceTimersByTimeAsync(3999);
        expect(trace.session.detach).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await trace.detachRequested.promise;
        trace.detachAcknowledged.resolve();
        await trace.outcome;

        expect(trace.observe).toHaveBeenCalledExactlyOnceWith();
        expect(trace.report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'incomplete',
                reason: 'flush-timeout',
                protocolTiming: {
                    endRequestedNodeMs: 0,
                    endAcknowledgedNodeMs: 10,
                    lastDataBatchNodeMs: null,
                    tracingCompleteNodeMs: null,
                    detachRequestedNodeMs: 4010,
                    detachAcknowledgedNodeMs: 4010,
                },
            })
        );
    });

    it('records a batch and completion during detach without admitting either into grading', async () => {
        vi.useFakeTimers();
        const trace = receiverTrace();
        await trace.endRequested.promise;
        await vi.advanceTimersByTimeAsync(10);
        trace.endAcknowledged.resolve();
        await vi.advanceTimersByTimeAsync(10);
        trace.session.emit('Tracing.dataCollected', { value: [{}] });
        await vi.advanceTimersByTimeAsync(3990);
        await trace.detachRequested.promise;
        await vi.advanceTimersByTimeAsync(2);
        trace.session.emit('Tracing.dataCollected', { value: [{}, {}] });
        await vi.advanceTimersByTimeAsync(3);
        trace.session.emit('Tracing.tracingComplete', { dataLossOccurred: false });
        await vi.advanceTimersByTimeAsync(1);
        trace.detachAcknowledged.resolve();
        await trace.outcome;

        expect(trace.report).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                status: 'incomplete',
                reason: 'flush-timeout',
                events: 1,
                protocolTiming: {
                    endRequestedNodeMs: 0,
                    endAcknowledgedNodeMs: 10,
                    lastDataBatchNodeMs: 4012,
                    tracingCompleteNodeMs: 4015,
                    detachRequestedNodeMs: 4010,
                    detachAcknowledgedNodeMs: 4016,
                },
            })
        );
        expect(trace.session.listenerCount('Tracing.dataCollected')).toBe(0);
        expect(trace.session.listenerCount('Tracing.tracingComplete')).toBe(0);
    });
});
