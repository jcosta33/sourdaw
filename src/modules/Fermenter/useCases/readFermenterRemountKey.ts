import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';

import { readFermenterProjectIdentity } from './readFermenterProjectIdentity';

/**
 * The key of the panel's controls: the project and the device. It leaves out the object ids the write guard
 * reads, which a reordered track changes while the controls must stay.
 */
export function readFermenterRemountKey(deviceId: string): string {
    const project = getCrdtDoc<Record<string, unknown>>('root');
    return JSON.stringify([...readFermenterProjectIdentity(project?.projectMeta), deviceId]);
}
