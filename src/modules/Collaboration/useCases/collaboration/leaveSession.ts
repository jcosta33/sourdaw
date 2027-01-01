import { projectStore } from '#/modules/Project/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type PeerMessage } from '../../models/CollaborationTypes';
import { collaborationStore } from '../../stores/collaborationStore';

import { clearRemovedPeerRecoveries } from './clearRemovedPeerRecoveries';
import { joinAttemptAuthority } from './joinAttemptAuthority';
import { sessionRuntimePrimitives as runtime } from './sessionManagement';

export async function leaveSession({
    announceKeptProject = true,
    clearRecoveries = false,
}: { announceKeptProject?: boolean; clearRecoveries?: boolean } = {}): Promise<void> {
    return runtime.runLifecycle(async () => {
        const owner = runtime.captureOwner();
        const state = collaborationStore.value;
        if (!owner && !state?.isEnabled) {
            runtime.state.openedSharedProject = null;
            if (clearRecoveries) {
                clearRemovedPeerRecoveries();
            }
            await runtime.settleRetainedTeardown();
            return;
        }
        if (!owner || runtime.canWrite(owner)) {
            joinAttemptAuthority.invalidate();
        }
        const requestWitness = joinAttemptAuthority.capture();
        const peerManager = owner?.peerManager ?? null;
        const localPeerId = state?.localPeerId ?? '';
        // Read before cleanup forgets it.
        const openedShared = runtime.state.openedSharedProject;
        runtime.retire(owner);
        if (peerManager) {
            const leaveMessage: PeerMessage = {
                type: 'peer-leave',
                peerId: localPeerId,
            };
            // Drain only the sends captured for this outgoing runtime. The
            // transport closes before durable storage settlement begins.
            await Promise.all(
                peerManager
                    .getConnectedPeerIds()
                    .map((peerId) =>
                        peerManager.sendCrdtSyncBuffered({ peerId, message: leaveMessage }).catch(() => undefined)
                    )
            );
        }

        runtime.closeTransport(owner);
        const removedCurrentRuntime = runtime.cleanup(owner, requestWitness, { closeTransport: false });
        if (!removedCurrentRuntime) {
            await runtime.settleRetainedTeardown();
            return;
        }

        collaborationStore.set({
            isEnabled: false,
            sessionId: null,
            localPeerId: null,
            localName: '',
            localColor: '',
            isHost: false,
            peers: [],
            connectionStatus: 'disconnected',
            error: null,
            quarantinedPeerIds: [],
        });
        announceSharedProjectKept(openedShared, announceKeptProject);
        if (clearRecoveries) {
            clearRemovedPeerRecoveries();
        }
        await runtime.settleRetainedTeardown();
    });
}

/** Say that the host's project stays open after leaving, when the join had opened it. */
function announceSharedProjectKept(
    openedShared: typeof runtime.state.openedSharedProject,
    announceKeptProject: boolean
): void {
    if (openedShared && announceKeptProject) {
        const left = `You left the session. "${projectStore.value?.name ?? ''}" is still open here.`;
        notifyUser(openedShared.ownProjectSaved ? `${left} Your own project is in Recent.` : left, 'info');
    }
}
