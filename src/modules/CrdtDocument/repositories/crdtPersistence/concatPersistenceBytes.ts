export function concatPersistenceBytes(base: Uint8Array, chunks: readonly Uint8Array[]): Uint8Array {
    if (chunks.length === 0) {
        return base;
    }
    let totalLength = base.length;
    for (const chunk of chunks) {
        totalLength += chunk.length;
    }
    const combined = new Uint8Array(totalLength);
    combined.set(base, 0);
    let offset = base.length;
    for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.length;
    }
    return combined;
}
