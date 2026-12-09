type AdmitNotePlan = (signal: AbortSignal) => Promise<void>;

export const offlineFaustNotePlans = new WeakMap<OfflineAudioContext, Map<AudioWorkletNode, AdmitNotePlan>>();
