import { collaborationStore } from '../../stores/collaborationStore';
import { type PresenceData } from '../collaborationQueries';

import { sessionRuntimePrimitives as runtime } from './sessionManagement';

export function broadcastPresence(data: Partial<Omit<PresenceData, 'peerId' | 'name' | 'color'>>): void {
    // A joiner still receiving has its own project open, which the host must not see.
    if (!runtime.state.peerManager || runtime.captureOwner()?.receiver) {
        return;
    }

    const state = collaborationStore.value;
    if (!state?.localPeerId) {
        return;
    }

    runtime.state.peerManager.broadcastPresence({
        type: 'presence',
        data: {
            ...data,
            peerId: state.localPeerId,
            name: state.localName,
            color: state.localColor,
        },
    });
}
