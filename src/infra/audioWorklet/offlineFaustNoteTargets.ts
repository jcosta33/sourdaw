const targets = new WeakSet<AudioNode>();

export function markOfflineFaustNoteTarget(node: AudioWorkletNode): void {
    targets.add(node);
}

export function isOfflineFaustNoteTarget(node: AudioNode): node is AudioWorkletNode {
    return targets.has(node);
}
