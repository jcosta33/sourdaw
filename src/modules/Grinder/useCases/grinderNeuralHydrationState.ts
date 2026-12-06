let projectEpoch = 0;
const generationByDevice = new Map<string, number>();
const lastHydratedDigestByDevice = new Map<string, string>();

/**
 * Runtime coordination state for live Grinder `.nam` model hydration.
 * Fences stale async IndexedDB restores across device removal, reload, and
 * project switch, and avoids redundant patch pushes on unrelated parameter edits.
 */
export const grinderNeuralHydration = {
    begin(deviceId: string): { projectEpoch: number; generation: number } {
        const generation = (generationByDevice.get(deviceId) ?? 0) + 1;
        generationByDevice.set(deviceId, generation);
        return { projectEpoch, generation };
    },
    isCurrent(deviceId: string, token: { projectEpoch: number; generation: number }): boolean {
        return token.projectEpoch === projectEpoch && generationByDevice.get(deviceId) === token.generation;
    },
    invalidateDevice(deviceId: string): void {
        const generation = (generationByDevice.get(deviceId) ?? 0) + 1;
        generationByDevice.set(deviceId, generation);
        lastHydratedDigestByDevice.delete(deviceId);
    },
    lastHydratedDigest(deviceId: string): string | undefined {
        return lastHydratedDigestByDevice.get(deviceId);
    },
    markHydrated(deviceId: string, modelDigest: string): void {
        lastHydratedDigestByDevice.set(deviceId, modelDigest);
    },
    clearHydrated(deviceId: string): void {
        lastHydratedDigestByDevice.delete(deviceId);
    },
    resetForProject(): void {
        projectEpoch += 1;
        generationByDevice.clear();
        lastHydratedDigestByDevice.clear();
    },
};
