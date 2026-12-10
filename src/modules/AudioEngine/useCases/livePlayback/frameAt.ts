/** The sample frame a position names, the rounding the writer indexes with. */
export function frameAt(time: number, sampleRate: number): number {
    return Math.round(time * sampleRate);
}
