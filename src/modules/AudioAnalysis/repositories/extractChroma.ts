export async function extractChroma(buffer: AudioBuffer, signal: AbortSignal): Promise<number[] | null> {
    if (signal.aborted) {
        return null;
    }
    const worker = new Worker(new URL('../workers/chromaWorker.ts', import.meta.url), { type: 'module' });
    const result = Promise.withResolvers<number[] | null>();
    function cancel(): void {
        result.resolve(null);
    }
    signal.addEventListener('abort', cancel);
    try {
        worker.onmessage = (event: MessageEvent<number[] | null>) => result.resolve(event.data);
        worker.onerror = () => result.reject(new Error('Key analysis worker failed'));
        worker.onmessageerror = () => result.reject(new Error('Unreadable key analysis response'));
        // Only the private copy can be detached. Playback owns the cached channel.
        const samples = buffer.getChannelData(0).slice();
        worker.postMessage({ samples, sampleRate: buffer.sampleRate }, [samples.buffer]);
        return await result.promise;
    } finally {
        signal.removeEventListener('abort', cancel);
        worker.terminate();
    }
}
