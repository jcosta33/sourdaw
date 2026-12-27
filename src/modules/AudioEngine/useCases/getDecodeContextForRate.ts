const MAX_CACHED_DECODE_CONTEXTS = 8;

const decodeContextsByRate = new Map<number, OfflineAudioContext>();
let cachedConstructor: typeof OfflineAudioContext | null = null;

/**
 * Return a cached 1-frame OfflineAudioContext at `sampleRate` for decoding
 * audio files at their container rate instead of the live context's rate.
 * Bounded to avoid exhausting browser/WKWebView context limits.
 */
export function getDecodeContextForRate(sampleRate: number): OfflineAudioContext | null {
    if (typeof OfflineAudioContext !== 'function') {
        return null;
    }
    if (OfflineAudioContext !== cachedConstructor) {
        decodeContextsByRate.clear();
        cachedConstructor = OfflineAudioContext;
    }
    const cached = decodeContextsByRate.get(sampleRate);
    if (cached) {
        return cached;
    }
    try {
        const context = new OfflineAudioContext(1, 1, sampleRate);
        if (decodeContextsByRate.size >= MAX_CACHED_DECODE_CONTEXTS) {
            const oldestKey = decodeContextsByRate.keys().next().value;
            if (oldestKey !== undefined) {
                decodeContextsByRate.delete(oldestKey);
            }
        }
        decodeContextsByRate.set(sampleRate, context);
        return context;
    } catch {
        return null;
    }
}
