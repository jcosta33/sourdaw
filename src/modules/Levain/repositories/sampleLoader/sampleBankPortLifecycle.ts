import { getLevainPortCloseSignal } from '#/infra/audioWorklet/levainPortLifetime';
import { logger } from '#/infra/logger/appLogger';

import { getProcessorEndedError } from './getProcessorEndedError';
import { isRecord } from './isRecord';

/**
 * What a port's loads have in common. `tail` settles when the newest load that
 * registered is over, and every load registers before it posts
 * `beginSampleBank`, so a load that waits on `tail` waits for every load that
 * can still commit. A load is over when the worklet has given its terminal
 * answer for a bank that did not commit, or when the release loop of a bank
 * that did has finished. `processorEnded` keeps the first end-of-life message:
 * a processor that faulted or was disposed gives no later bank answer (a
 * disposed one posts nothing for a load's messages, a faulted one posts its
 * `error` again), so no later load can complete. ADR 0052's Message contract
 * tables every answer by state.
 */
type PortLoads = {
    tail: Promise<void>;
    processorEnded: Error | null;
    releaseRetiredBank: (loadToken: number, options: { onOver: () => void; canRequest?: boolean }) => void;
};

const portLoads = new WeakMap<MessagePort, PortLoads>();

export function portLoadsOf(nodePort: MessagePort): PortLoads {
    const known = portLoads.get(nodePort);
    if (known) {
        return known;
    }
    const created: PortLoads = {
        tail: Promise.resolve(),
        processorEnded: null,
        releaseRetiredBank: (loadToken, options) => releaseRetiredBank(nodePort, created, loadToken, options),
    };
    nodePort.addEventListener('message', (event: MessageEvent<unknown>) => {
        const message = event.data;
        if (!isRecord(message) || created.processorEnded) {
            return;
        }
        created.processorEnded = getProcessorEndedError(message) ?? null;
    });
    portLoads.set(nodePort, created);
    return created;
}

/**
 * Ask the worklet to free the bank this load retired, one bounded step per
 * message, re-asking while it answers that more is left, then call `onOver`.
 * The retired bank is the one a commit displaced, or the staged bank an abort
 * discarded; neither the commit nor the abort frees anything, and the load
 * that started this does not wait on the loop: it has already settled. The
 * port delivers this after any `abortSampleBank` the load posted, so the
 * request always finds the bank retired. A closed port, or a processor that
 * has ended or ends meanwhile, stops the loop too: it gives no
 * `retiredBankReleased`, so no answer would come and every later load on the
 * port would wait for it.
 */
function releaseRetiredBank(
    nodePort: MessagePort,
    loads: PortLoads,
    loadToken: number,
    { onOver, canRequest = true }: { onOver: () => void; canRequest?: boolean }
): void {
    const portClosed = getLevainPortCloseSignal(nodePort);
    let stopped = false;
    function stop(): void {
        if (stopped) {
            return;
        }
        stopped = true;
        nodePort.removeEventListener('message', onMessage);
        portClosed.removeEventListener('abort', stop);
        onOver();
    }
    function request(): void {
        try {
            nodePort.postMessage({ type: 'releaseRetiredBank', loadToken });
        } catch (error) {
            // Keep the fence until an authoritative end, even if posting failed.
            logger.warn('Levain retired bank release post failed', error);
        }
    }
    function onMessage(event: MessageEvent<unknown>): void {
        const message = event.data;
        if (!isRecord(message)) {
            return;
        }
        if (getProcessorEndedError(message)) {
            stop();
            return;
        }
        if (!canRequest || message.type !== 'retiredBankReleased' || message.loadToken !== loadToken) {
            return;
        }
        if (message.done === true) {
            stop();
            return;
        }
        request();
    }

    if (loads.processorEnded || portClosed.aborted) {
        onOver();
        return;
    }
    nodePort.addEventListener('message', onMessage);
    portClosed.addEventListener('abort', stop, { once: true });
    if (canRequest) {
        request();
    }
}
