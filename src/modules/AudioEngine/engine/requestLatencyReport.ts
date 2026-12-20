import { LATENCY_REPORT_MESSAGE_TYPE, REPORT_LATENCY_MESSAGE_TYPE } from '../models/OfflineLatencyReport';

/** As long as a device's ready handshake may take; the answer needs no more work than that. */
const LATENCY_REPORT_TIMEOUT_MS = 10_000;

function readLatencyReport(data: unknown): number | null | undefined {
    if (
        typeof data !== 'object' ||
        data === null ||
        !('type' in data) ||
        data.type !== LATENCY_REPORT_MESSAGE_TYPE ||
        !('latency' in data)
    ) {
        return undefined;
    }
    return typeof data.latency === 'number' && Number.isSafeInteger(data.latency) && data.latency >= 0
        ? data.latency
        : null;
}

/**
 * Ask a latent device's processor for its engine's latency in frames, after
 * every parameter already posted on `port`. The port delivers in order, so the
 * answer describes the engine those parameters left behind.
 *
 * Rejects when the processor holds no healthy engine, answers with something
 * that is not a frame count, or does not answer in time.
 */
export function requestLatencyReport(port: MessagePort, deviceType: string): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        const settle = (): void => {
            clearTimeout(timeout);
            port.removeEventListener('message', onMessage);
        };
        const onMessage = (event: MessageEvent<unknown>): void => {
            const latency = readLatencyReport(event.data);
            if (latency === undefined) {
                return;
            }
            settle();
            if (latency === null) {
                reject(new Error(`${deviceType} reported no latency: its engine is not running`));
                return;
            }
            resolve(latency);
        };
        const timeout = setTimeout(() => {
            settle();
            reject(new Error(`${deviceType} did not report its latency within ${LATENCY_REPORT_TIMEOUT_MS} ms`));
        }, LATENCY_REPORT_TIMEOUT_MS);
        port.addEventListener('message', onMessage);
        port.postMessage({ type: REPORT_LATENCY_MESSAGE_TYPE });
    });
}
