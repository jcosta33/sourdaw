import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

/** Give one voice call its own unity leaf, summed into the strip input through the deterministic sum. */
export function createOfflineVoiceLeaf(context: BaseAudioContext, destination: AudioNode): GainNode {
    const leaf = context.createGain();
    leaf.gain.value = 1;
    offlineDeterministicSum(context).connect(leaf, destination);
    return leaf;
}
