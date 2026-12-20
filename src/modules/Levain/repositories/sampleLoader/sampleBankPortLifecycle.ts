import { getLevainPortCloseSignal } from '#/infra/audioWorklet/levainPortLifetime';
import { logger } from '#/infra/logger/appLogger';

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/** The worklet's own end-of-life messages: `error` after a fault, `disposed` after teardown. */
export function isProcessorEnd(message: Record<string, unknown>): boolean {
    return message.type === 'disposed' || message.type === 'error';
}

export function processorEndedError(message: Record<string, unknown>): Error {
    const detail = typeof message.message === 'string' ? `: ${message.message}` : '';
    return new Error(`Levain processor ended during sample-bank loading${detail}`);
}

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
};

const portLoads = new WeakMap<MessagePort, PortLoads>();

export function portLoadsOf(nodePort: MessagePort): PortLoads {
    const known = portLoads.get(nodePort);
    if (known) {
        return known;
    }
    const created: PortLoads = { tail: Promise.resolve(), processorEnded: null };
    nodePort.addEventListener('message', (event: MessageEvent<unknown>) => {
        const message = event.data;
        if (isRecord(message) && isProcessorEnd(message)) {
            created.processorEnded ??= processorEndedError(message);
        }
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
export function releaseRetiredBank(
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
        if (isProcessorEnd(message)) {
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
