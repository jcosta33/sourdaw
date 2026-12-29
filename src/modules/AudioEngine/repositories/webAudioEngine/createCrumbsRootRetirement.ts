import type { TrackNode } from '../../engine/TrackNode';
import type { RetiredCrumbsInitializationResult } from '../../models/RuntimeGraphDelta';
import type { RuntimeGraphRevision } from './createRuntimeGraphRevision';

type CrumbsRootRetirementPorts = Readonly<{
    trackNodes: ReadonlyMap<string, TrackNode>;
    mutateRuntimeGraph: RuntimeGraphRevision['mutate'];
}>;

/** Owns the root token and retires every live Crumbs worklet for one project root. */
export function createCrumbsRootRetirement(ports: CrumbsRootRetirementPorts) {
    let rootToken: symbol | null = null;

    function isCurrent(token: symbol): boolean {
        return rootToken === token;
    }

    function reset(): void {
        rootToken = null;
    }

    function retire(): { token: symbol; trackIds: string[]; diagnostics: string[] } {
        const token = Symbol('crumbs root');
        rootToken = token;
        const trackIds: string[] = [];
        const diagnostics: string[] = [];
        ports.mutateRuntimeGraph(() => {
            let changed = false;
            for (const [trackId, node] of ports.trackNodes) {
                if (rootToken !== token) {
                    break;
                }
                try {
                    const result = node.retireCrumbsWorklets(token);
                    if (result.found) {
                        trackIds.push(trackId);
                    }
                    changed ||= result.changed;
                } catch (error) {
                    trackIds.push(trackId);
                    changed = true;
                    diagnostics.push(`Track ${trackId}: ${String(error)}`);
                }
            }
            return { value: undefined, changed };
        });
        return { token, trackIds, diagnostics };
    }

    function initialize(
        input: unknown,
        token: symbol,
        rehydrate: (input: unknown, token: symbol) => RetiredCrumbsInitializationResult
    ): RetiredCrumbsInitializationResult {
        if (!isCurrent(token)) {
            return {
                status: 'discarded',
                graph: { acceptance: 'rejected', application: 'not-applied', reason: 'Stale Crumbs root token' },
            };
        }
        return rehydrate(input, token);
    }

    return { isCurrent, reset, retire, initialize };
}
