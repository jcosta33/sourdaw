import { type ClapAuxReturn } from '#/modules/Routing/events';
import { clapAuxReturnKey } from '#/modules/Routing/stores';

import {
    readNativeClapAuxReturnStatus,
    setNativeClapAuxReturnStatus,
} from '../../stores/nativeClapAuxReturnStatusStore';

import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';

/** Release the old live edge after a stopped project action commits. The next Play admits the new intent. */
export function clearParkedNativeClapAuxReturn(previous: ClapAuxReturn): Promise<void> {
    const { busId } = previous;
    const status = readNativeClapAuxReturnStatus(busId);
    return queueOnNativeLiveGraphSession(async () => {
        const { backend, rolling } = nativeLiveGraphSession;
        if (
            !backend ||
            rolling ||
            !status?.admission ||
            readNativeClapAuxReturnStatus(busId) !== status ||
            clapAuxReturnKey(status.route) !== clapAuxReturnKey(previous)
        ) {
            return;
        }
        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                { kind: 'disconnect-clap-aux-return', busId, engineIncarnation: status.admission.engineIncarnation },
            ],
        });
        if (result.application === 'applied' && readNativeClapAuxReturnStatus(busId) === status) {
            setNativeClapAuxReturnStatus(busId, undefined);
        }
    });
}
