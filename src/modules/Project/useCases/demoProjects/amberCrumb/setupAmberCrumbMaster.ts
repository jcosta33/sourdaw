import { buildDevice } from '../../projectTemplates/templateHelpers/buildDevice';
import { setMasterChain } from '../../projectTemplates/templateHelpers/setMasterChain';

import type { Track } from '#/modules/Arrangement/stores';

export function setupAmberCrumbMaster(masterTrack: Track): string {
    setMasterChain(masterTrack, 'lofi');
    const warmGlue = buildDevice({
        type: 'gluten',
        name: 'Warm Glue',
        params: {
            topology: 0,
            amount: 40,
            threshold: -16,
            ratio: 2,
            attack: 40,
            release: 250,
            knee: 10,
            makeup: 0,
            mix: 1,
            autoMakeup: 1,
            autoRelease: 1,
        },
    });
    const widener = buildDevice({
        type: 'builtin-stereo-widener',
        name: 'Amber Width',
        params: { 'width-amount': 0.88, 'width-mono-bass-steep': 1 },
    });
    const crust = buildDevice({
        type: 'crust',
        name: 'Crust Limiter',
        params: {
            gain: 2.2,
            ceiling: -1,
            lookahead: 2,
            attackAuto: 1,
            releaseAuto: 1,
            truePeak: 1,
            oversampling: 4,
            satEnabled: 1,
            satDrive: 2.8,
            satMix: 28,
            scHpfEnabled: 1,
            scHpfFreq: 80,
        },
    });
    const proofIndex = masterTrack.devices.findIndex((device) => device.type === 'proof');
    if (proofIndex < 0) {
        throw new Error('The lo-fi master chain requires Proof');
    }
    const beforeProof = masterTrack.devices
        .slice(0, proofIndex)
        .map((device) => (device.type === 'gluten' ? warmGlue : device));
    const proof = masterTrack.devices.slice(proofIndex, proofIndex + 1);
    const afterProof = masterTrack.devices.slice(proofIndex + 1);
    masterTrack.devices = [...beforeProof, widener, ...proof, crust, ...afterProof];
    return widener.id;
}
