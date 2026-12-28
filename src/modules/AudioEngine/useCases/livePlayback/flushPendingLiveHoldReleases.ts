import { clearPendingLiveHoldReleases } from './clearPendingLiveHoldReleases';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { snapshotPendingLiveHoldReleases } from './snapshotPendingLiveHoldReleases';

/** One batch of what is owed. Runs on the session's chain. */
export async function flushPendingLiveHoldReleases(): Promise<void> {
    const backend = nativeLiveGraphSession.backend;
    if (!backend) {
        // No session holds a claim to release.
        clearPendingLiveHoldReleases();
        return;
    }
    const owed = snapshotPendingLiveHoldReleases();
    if (owed.commands.length === 0) {
        return;
    }
    const result = await backend.apply({ schemaVersion: 1, commands: owed.commands });
    if (result.application === 'applied') {
        owed.settle();
    }
}
