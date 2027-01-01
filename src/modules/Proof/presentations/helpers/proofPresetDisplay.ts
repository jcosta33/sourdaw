import { type ProofPatch } from '../../models/ProofPatch';
import { PROOF_PRESETS } from '../../useCases/proofPresets';

export function proofPresetDisplayName(patch: ProofPatch): string {
    const matched = PROOF_PRESETS.find((preset) => preset.id === patch.presetId);
    if (matched) {
        return matched.name;
    }
    if (patch.name === 'Init') {
        return 'Init';
    }
    return `Custom · ${patch.name}`;
}

function findCurrentPresetIndex(patch: ProofPatch): number {
    const byId = PROOF_PRESETS.findIndex((preset) => preset.id === patch.presetId);
    if (byId !== -1) {
        return byId;
    }
    return PROOF_PRESETS.findIndex((preset) => preset.name === patch.name);
}

export function getSteppedProofPresetId(patch: ProofPatch, offset: -1 | 1): string {
    const count = PROOF_PRESETS.length;
    const currentIndex = findCurrentPresetIndex(patch);
    const lastIndex = count - 1;
    let nextIndex: number;
    if (currentIndex !== -1) {
        nextIndex = (currentIndex + offset + count) % count;
    } else if (offset === 1) {
        nextIndex = 0;
    } else {
        nextIndex = lastIndex;
    }
    const target = PROOF_PRESETS[nextIndex];
    if (!target) {
        throw new Error(`Missing Proof factory preset at index ${nextIndex}`);
    }
    return target.id;
}
