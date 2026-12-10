/**
 * Narrow the session's record of what the engine's chains hold onto the
 * strips an unload's own release touched (#3793).
 *
 * An unload changes native strip state with no batch of its own for
 * `recordNativeChains` to read, so its released strips arrive here instead,
 * through the sink `registerReleasedStripReportSink` wires up in
 * `src/app/bootstrap.ts`. Unlike `recordNativeChains`, which may add a strip
 * the session never built, this only ever narrows one it already holds: an
 * unload never creates a strip, and a report naming one this session did not
 * build has nothing here to narrow.
 *
 * The write runs through `queueOnNativeLiveGraphSession`, taking its place in
 * the session order behind any mirror batch already in flight (#3888): the
 * reply carrying a report returns only after third-party plugin teardown of
 * unbounded length, so a report captured before a concurrent mirror batch
 * commits could otherwise be applied after that batch's own report and
 * re-widen the mirror with devices the engine no longer holds. The filter
 * runs inside the queued work for the same reason — the set of held strips is
 * read at the moment the write lands, not when the reply arrived.
 */

import { announceNativeCarriedChainChange } from './announceNativeCarriedChainChange';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';

/**
 * One strip's chain as an unload's release left it, as this use case reads
 * it.
 *
 * Its own local DTO rather than the backend's `AudioGraphStripReport`: this
 * only ever narrows a chain already held by id, so it reads no more than
 * `id` and `deviceIds` and never promotes the backend's report contract onto
 * this barrel-exported function's own signature.
 */
export type NativeChainRelease = {
    id: string;
    deviceIds: readonly string[];
};

export function recordNativeChainReleases(reports: readonly NativeChainRelease[]): Promise<void> {
    return queueOnNativeLiveGraphSession(() => Promise.resolve(narrowHeldNativeChains(reports)));
}

function narrowHeldNativeChains(reports: readonly NativeChainRelease[]): void {
    const held = reports.filter((report) => nativeLiveGraphSession.nativeChainByStripId.has(report.id));
    if (held.length === 0) {
        return;
    }
    const next = new Map(nativeLiveGraphSession.nativeChainByStripId);
    const previewTargets = new Map(nativeLiveGraphSession.grandBoulePreviewTargetsByStripId);
    for (const report of held) {
        next.set(report.id, report.deviceIds);
        const remainingTargets = previewTargets
            .get(report.id)
            ?.filter(({ deviceId }) => report.deviceIds.includes(deviceId));
        if (remainingTargets?.length) {
            previewTargets.set(report.id, remainingTargets);
        } else {
            previewTargets.delete(report.id);
        }
    }
    nativeLiveGraphSession.nativeChainByStripId = next;
    nativeLiveGraphSession.grandBoulePreviewTargetsByStripId = previewTargets;
    announceNativeCarriedChainChange();
}
