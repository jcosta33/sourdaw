/**
 * The session's record of what the engine's chains hold, with a batch's strip
 * reports folded over `record` (#3575): each reported strip takes the devices
 * its report names, and every other strip keeps its entry.
 */

import { type AudioGraphStripReport } from '../../models/AudioGraphBackend';

import { type NativeLiveGraphSession } from './nativeLiveGraphSessionState';

type NativeChainRecord = Pick<NativeLiveGraphSession, 'nativeChainByStripId' | 'grandBoulePreviewTargetsByStripId'>;

export function foldNativeChainReports(
    record: NativeChainRecord,
    reports: readonly AudioGraphStripReport[]
): NativeChainRecord {
    const nativeChainByStripId = new Map(record.nativeChainByStripId);
    const grandBoulePreviewTargetsByStripId = new Map(record.grandBoulePreviewTargetsByStripId);
    for (const report of reports) {
        nativeChainByStripId.set(report.id, report.deviceIds);
        if (report.grandBoulePreviewTargets?.length) {
            grandBoulePreviewTargetsByStripId.set(report.id, report.grandBoulePreviewTargets);
        } else {
            grandBoulePreviewTargetsByStripId.delete(report.id);
        }
    }
    return { nativeChainByStripId, grandBoulePreviewTargetsByStripId };
}
