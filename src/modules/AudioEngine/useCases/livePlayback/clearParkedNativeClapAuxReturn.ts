import { nativeClapAuxReturnStatusStore } from '../../stores/nativeClapAuxReturnStatusStore';

import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';

/** Release the old live edge after a stopped project action commits. The next Play admits the new intent. */
export function clearParkedNativeClapAuxReturn(): Promise<void> {
    return queueOnNativeLiveGraphSession(async () => {
        const { backend, rolling } = nativeLiveGraphSession;
        if (!backend || rolling || !nativeClapAuxReturnStatusStore.value?.admission) {
            return;
        }
        const result = await backend.apply({ schemaVersion: 1, commands: [{ kind: 'disconnect-clap-aux-return' }] });
        if (result.application === 'applied') {
            nativeClapAuxReturnStatusStore.set({ route: null, active: false, reason: null });
        }
    });
}
