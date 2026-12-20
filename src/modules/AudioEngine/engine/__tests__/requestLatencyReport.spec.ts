import { afterEach, describe, expect, it, vi } from 'vitest';

import { LATENCY_REPORT_MESSAGE_TYPE, REPORT_LATENCY_MESSAGE_TYPE } from '../../models/OfflineLatencyReport';
import { requestLatencyReport } from '../requestLatencyReport';

type PortPair = { requester: MessagePort; responder: MessagePort };

function openPorts(): PortPair {
    const { port1, port2 } = new MessageChannel();
    return { requester: port1, responder: port2 };
}

/** The processor side: reads the one request the requester posts. */
function nextMessage(port: MessagePort): Promise<unknown> {
    return new Promise((resolve) => {
        port.addEventListener('message', (event) => resolve(event.data), { once: true });
        port.start();
    });
}

/** Resolves once `port` has delivered `count` messages, so a no-effect message is known to have arrived. */
function deliveries(port: MessagePort, count: number): Promise<void> {
    return new Promise((resolve) => {
        let seen = 0;
        port.addEventListener('message', () => {
            seen += 1;
            if (seen === count) {
                resolve();
            }
        });
        port.start();
    });
}

function answer(responder: MessagePort, data: unknown): void {
    responder.postMessage(data);
}

const openedPorts: MessagePort[] = [];

function track({ requester, responder }: PortPair): PortPair {
    openedPorts.push(requester, responder);
    return { requester, responder };
}

describe('requestLatencyReport', () => {
    afterEach(() => {
        for (const port of openedPorts.splice(0)) {
            port.close();
        }
        vi.useRealTimers();
    });

    it('posts the report-latency request and resolves the exact frame count the device answers', async () => {
        const { requester, responder } = track(openPorts());
        const request = nextMessage(responder);

        const pending = requestLatencyReport(requester, 'gluten');
        expect(await request).toEqual({ type: REPORT_LATENCY_MESSAGE_TYPE });
        answer(responder, { type: LATENCY_REPORT_MESSAGE_TYPE, latency: 37 });

        await expect(pending).resolves.toBe(37);
    });

    it('resolves a zero-frame answer as a real latency', async () => {
        const { requester, responder } = track(openPorts());
        const request = nextMessage(responder);

        const pending = requestLatencyReport(requester, 'gluten');
        await request;
        answer(responder, { type: LATENCY_REPORT_MESSAGE_TYPE, latency: 0 });

        await expect(pending).resolves.toBe(0);
    });

    it('ignores an unrelated message and still resolves the later report', async () => {
        const { requester, responder } = track(openPorts());
        const request = nextMessage(responder);

        const pending = requestLatencyReport(requester, 'gluten');
        await request;
        answer(responder, { type: 'ready', latency: 5 });
        answer(responder, 'not even an object');
        answer(responder, null);
        answer(responder, { type: LATENCY_REPORT_MESSAGE_TYPE });
        answer(responder, { type: LATENCY_REPORT_MESSAGE_TYPE, latency: 37 });

        await expect(pending).resolves.toBe(37);
    });

    it('rejects when the device reports null because its engine is not running', async () => {
        const { requester, responder } = track(openPorts());
        const request = nextMessage(responder);

        const pending = requestLatencyReport(requester, 'crust');
        await request;
        answer(responder, { type: LATENCY_REPORT_MESSAGE_TYPE, latency: null });

        await expect(pending).rejects.toThrow('crust reported no latency: its engine is not running');
    });

    it.each([-1, 1.5])('rejects a report of %s frames as no latency', async (latency) => {
        const { requester, responder } = track(openPorts());
        const request = nextMessage(responder);

        const pending = requestLatencyReport(requester, 'bacteria');
        await request;
        answer(responder, { type: LATENCY_REPORT_MESSAGE_TYPE, latency });

        await expect(pending).rejects.toThrow('bacteria reported no latency: its engine is not running');
    });

    it('stops listening once settled, so a later message changes nothing', async () => {
        const { requester, responder } = track(openPorts());
        const removeSpy = vi.spyOn(requester, 'removeEventListener');
        const request = nextMessage(responder);

        const pending = requestLatencyReport(requester, 'gluten');
        await request;
        answer(responder, { type: LATENCY_REPORT_MESSAGE_TYPE, latency: 37 });
        await expect(pending).resolves.toBe(37);

        expect(removeSpy).toHaveBeenCalledWith('message', expect.any(Function));
        const later = deliveries(requester, 1);
        answer(responder, { type: LATENCY_REPORT_MESSAGE_TYPE, latency: 99 });
        await later;
        await expect(pending).resolves.toBe(37);
    });

    it('rejects naming the device when no answer arrives within 10000 ms, and then stops listening', async () => {
        vi.useFakeTimers();
        const { requester } = track(openPorts());
        const removeSpy = vi.spyOn(requester, 'removeEventListener');

        const pending = requestLatencyReport(requester, 'proof');
        const outcome = expect(pending).rejects.toThrow('proof did not report its latency within 10000 ms');
        await vi.advanceTimersByTimeAsync(9_999);
        expect(removeSpy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);

        await outcome;
        expect(removeSpy).toHaveBeenCalledWith('message', expect.any(Function));
    });
});
