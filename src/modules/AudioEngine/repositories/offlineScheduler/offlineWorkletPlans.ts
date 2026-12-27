type AdmitWorkletPlan = (signal: AbortSignal) => Promise<void>;

export const offlineWorkletPlans = new WeakMap<OfflineAudioContext, Map<AudioWorkletNode, AdmitWorkletPlan>>();

export function registerOfflineWorkletPlan(
    ctx: OfflineAudioContext,
    node: AudioWorkletNode,
    prepare: AdmitWorkletPlan
): () => void {
    let plans = offlineWorkletPlans.get(ctx);
    if (plans === undefined) {
        plans = new Map();
        offlineWorkletPlans.set(ctx, plans);
    }
    plans.set(node, prepare);
    return () => plans.delete(node);
}
