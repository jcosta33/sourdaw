/** The frames the render delayed the other strips by for one device, from its resolved figure. */
export function readCompensatedFrames(
    deviceLatencyMs: ReadonlyMap<string, number> | undefined,
    deviceId: string,
    sampleRate: number
): number {
    return Math.round(((deviceLatencyMs?.get(deviceId) ?? 0) * sampleRate) / 1000);
}
