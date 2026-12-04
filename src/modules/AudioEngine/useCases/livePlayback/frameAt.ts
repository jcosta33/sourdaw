/** The sample frame a time lands on, which is how the engine orders events. */
export function frameAt(time: number, sampleRate: number): number {
    return Math.round(time * sampleRate);
}
