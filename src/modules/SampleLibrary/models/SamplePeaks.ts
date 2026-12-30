/** The loudest magnitude in each of `count` equal slices, across every channel. */
export function readSamplePeaks(channels: readonly Float32Array[], count: number): number[] {
    return Array.from({ length: count }, (_, slice) => {
        let peak = 0;
        for (const channel of channels) {
            const start = Math.floor((slice * channel.length) / count);
            const end = Math.floor(((slice + 1) * channel.length) / count);
            for (const value of channel.subarray(start, end)) {
                peak = Math.max(peak, Math.abs(value));
            }
        }
        return peak;
    });
}
