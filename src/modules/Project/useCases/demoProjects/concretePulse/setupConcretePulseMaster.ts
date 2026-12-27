import { buildDevice } from '../../projectTemplates/templateHelpers/buildDevice';
import { setMasterChain } from '../../projectTemplates/templateHelpers/setMasterChain';

import type { Track } from '#/modules/Arrangement/stores';

export function setupConcretePulseMaster(masterTrack: Track): string {
    setMasterChain(masterTrack, 'edm');
    const widener = buildDevice({
        type: 'builtin-stereo-widener',
        name: 'Master Width',
        params: { 'width-amount': 1, 'width-mono-bass-steep': 1 },
    });
    masterTrack.devices = [...masterTrack.devices, widener];
    return widener.id;
}
