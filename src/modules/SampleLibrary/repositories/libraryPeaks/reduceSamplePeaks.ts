import { type PeaksWorkerRequest } from '../../models/SamplePeaks';

const TIMEOUT_MS = 30_000;

function isPeaksReply(value: unknown, request: PeaksWorkerRequest): value is number[][] {
    if (!Array.isArray(value) || value.length !== request.sounds.length) {
        return false;
    }
    return value.every(
        (peaks: unknown) =>
            Array.isArray(peaks) && peaks.length === request.count && peaks.every((peak) => Number.isFinite(peak))
    );
}

/** Takes the peaks in a worker that lives for this call. The channels are copied, so the caller keeps its own. */
export function reduceSamplePeaks({ sounds, count }: PeaksWorkerRequest): Promise<number[][]> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('../../workers/peaksWorker.ts', import.meta.url), { type: 'module' });
        const fail = (): void => {
            clearTimeout(timer);
            worker.terminate();
            reject(new Error('Waveform worker failed'));
        };
        const timer = setTimeout(fail, TIMEOUT_MS);
        const copies = sounds.map((channels) => channels.map((channel) => channel.slice()));
        const request: PeaksWorkerRequest = { sounds: copies, count };
        worker.onmessage = (event: MessageEvent<unknown>): void => {
            if (!isPeaksReply(event.data, request)) {
                fail();
                return;
            }
            clearTimeout(timer);
            worker.terminate();
            resolve(event.data);
        };
        worker.onerror = fail;
        worker.onmessageerror = fail;
        worker.postMessage(request, copies.flatMap((channels) => channels.map((channel) => channel.buffer)));
    });
}
