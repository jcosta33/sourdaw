import { buildDevice } from '../../projectTemplates/templateHelpers/buildDevice';
import { setMasterChain } from '../../projectTemplates/templateHelpers/setMasterChain';

import type { Track } from '#/modules/Arrangement/stores';

export function setupGlassCanopyMaster(masterTrack: Track): string {
    setMasterChain(masterTrack, 'cinematic');
    const widener = buildDevice({
        type: 'builtin-stereo-widener',
        name: 'Canopy Width',
        params: { 'width-amount': 0.85, 'width-mono-bass-steep': 1 },
    });
    const proofIndex = masterTrack.devices.findIndex((device) => device.type === 'proof');
    if (proofIndex < 0) {
        throw new Error('The cinematic master chain requires Proof');
    }
    masterTrack.devices = [
        ...masterTrack.devices.slice(0, proofIndex),
        widener,
        ...masterTrack.devices.slice(proofIndex),
    ];
    return widener.id;
}
