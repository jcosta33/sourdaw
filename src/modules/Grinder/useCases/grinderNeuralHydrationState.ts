let projectEpoch = 0;
const generationByDevice = new Map<string, number>();
const lastHydratedDigestByDevice = new Map<string, string>();
const lastIssueKeyByDevice = new Map<string, string>();

/**
 * Runtime coordination state for live Grinder `.nam` model hydration.
 * Fences stale async IndexedDB restores across device removal, reload,
 * explicit user/preset writes, and project switch, and avoids redundant patch
 * or warning writes on unrelated CRDT changes.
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
        lastIssueKeyByDevice.delete(deviceId);
    },
    lastHydratedDigest(deviceId: string): string | undefined {
        return lastHydratedDigestByDevice.get(deviceId);
    },
    lastIssueKey(deviceId: string): string | undefined {
        return lastIssueKeyByDevice.get(deviceId);
    },
    markHydrated(deviceId: string, modelDigest: string): void {
        lastHydratedDigestByDevice.set(deviceId, modelDigest);
        lastIssueKeyByDevice.delete(deviceId);
    },
    markIssue(deviceId: string, issueKey: string): void {
        lastHydratedDigestByDevice.delete(deviceId);
        lastIssueKeyByDevice.set(deviceId, issueKey);
    },
    clearHydrated(deviceId: string): void {
        lastHydratedDigestByDevice.delete(deviceId);
        lastIssueKeyByDevice.delete(deviceId);
    },
    recordExplicitSync(deviceId: string, modelDigest: string | null): { projectEpoch: number; generation: number } {
        const generation = (generationByDevice.get(deviceId) ?? 0) + 1;
        generationByDevice.set(deviceId, generation);
        lastIssueKeyByDevice.delete(deviceId);
        if (modelDigest === null) {
            lastHydratedDigestByDevice.delete(deviceId);
        } else {
            lastHydratedDigestByDevice.set(deviceId, modelDigest);
        }
        return { projectEpoch, generation };
    },
    resetForProject(): void {
        projectEpoch += 1;
        generationByDevice.clear();
        lastHydratedDigestByDevice.clear();
        lastIssueKeyByDevice.clear();
    },
};
