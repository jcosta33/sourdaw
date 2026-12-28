/**
 * Float is a non-PCM format, so its `fmt ` carries a zero cbSize and a `fact` chunk follows it.
 * An odd-sized `data` body takes one pad byte, which the RIFF size counts and the data size does not.
 */
export function planWavLayout(bitDepth: 16 | 24 | 32, dataLength: number) {
    const fmtSize = bitDepth === 32 ? 18 : 16;
    const factChunkLength = bitDepth === 32 ? 12 : 0;
    // RIFF/WAVE (12), the `fmt ` chunk, the `fact` chunk and the `data` chunk header (8).
    const headerLength = 12 + 8 + fmtSize + factChunkLength + 8;
    const padLength = dataLength % 2;
    return { fmtSize, factChunkLength, headerLength, padLength, totalLength: headerLength + dataLength + padLength };
}
