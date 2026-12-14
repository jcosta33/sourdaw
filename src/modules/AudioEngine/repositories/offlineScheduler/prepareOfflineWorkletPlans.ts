import { offlineWorkletPlans } from './offlineWorkletPlans';

const claimedContexts = new WeakSet<OfflineAudioContext>();

type WorkletAdmissionCancel = {
    isCancelled: () => boolean;
    createCancelError: () => Error;
};

export function prepareOfflineWorkletPlans(
    ctx: OfflineAudioContext,
    cancelSource: WorkletAdmissionCancel
): Promise<void> | 'already-claimed' | undefined {
    if (claimedContexts.has(ctx)) {
        return 'already-claimed';
    }
    const plans = offlineWorkletPlans.get(ctx);
    if (plans === undefined || plans.size === 0) {
        return undefined;
    }
    // OfflineAudioContext is single-use. Keep this seal even if admission
    // fails, since some nodes may already have accepted the plan.
    claimedContexts.add(ctx);
    offlineWorkletPlans.delete(ctx);
    return admit(plans);

    async function admit(pending: NonNullable<typeof plans>): Promise<void> {
        const controller = new AbortController();
        function checkCancel(): void {
            if (cancelSource.isCancelled()) {
                controller.abort(cancelSource.createCancelError());
            }
        }

        checkCancel();
        controller.signal.throwIfAborted();
        const timer = setInterval(checkCancel, 25);
        try {
            await Promise.all(Array.from(pending.values(), (prepare) => prepare(controller.signal)));
            checkCancel();
            controller.signal.throwIfAborted();
        } catch (error) {
            controller.abort(error);
            throw error;
        } finally {
            clearInterval(timer);
        }
    }
}
