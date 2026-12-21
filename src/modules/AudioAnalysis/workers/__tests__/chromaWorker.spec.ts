import { expect, it, vi } from 'vitest';

import { chromaFromSamples, type ChromaFromSamplesInput } from '../../transformers/chromaFromSamples';

it('processes dedicated worker messages and rejects a different origin', async () => {
    const scope: {
        location: { origin: string };
        postMessage: (result: number[] | null) => void;
        onmessage?: (event: MessageEvent<ChromaFromSamplesInput>) => void;
    } = { location: { origin: 'https://example.test' }, postMessage: vi.fn() };
    vi.stubGlobal('self', scope);
    try {
        await import('../chromaWorker');
        if (!scope.onmessage) {
            throw new Error('Missing worker handler');
        }
        const sampleRate = 48000;
        const samples = Float32Array.from({ length: 8192 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / sampleRate));
        const data = { samples, sampleRate };
        scope.onmessage(new MessageEvent('message', { data, origin: 'https://other.test' }));
        expect(scope.postMessage).not.toHaveBeenCalled();
        scope.onmessage(new MessageEvent('message', { data }));
        const expected = chromaFromSamples(data);
        expect(expected).toHaveLength(12);
        expect(scope.postMessage).toHaveBeenCalledExactlyOnceWith(expected);
    } finally {
        vi.unstubAllGlobals();
    }
});
