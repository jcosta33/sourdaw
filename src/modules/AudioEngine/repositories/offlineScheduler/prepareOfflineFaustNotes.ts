import { offlineFaustNotePlans } from './offlineFaustNotePlans';

const claimedContexts = new WeakSet<OfflineAudioContext>();

type NoteAdmissionCancel = {
    isCancelled: () => boolean;
    createCancelError: () => Error;
};

export function prepareOfflineFaustNotes(
    ctx: OfflineAudioContext,
    cancelSource: NoteAdmissionCancel
): Promise<void> | 'already-claimed' | undefined {
    if (claimedContexts.has(ctx)) {
        return 'already-claimed';
    }
    const plans = offlineFaustNotePlans.get(ctx);
    if (plans === undefined || plans.size === 0) {
        return undefined;
    }
    // OfflineAudioContext is single-use. Keep this seal even if admission
    // fails, since some nodes may already have accepted the plan.
    claimedContexts.add(ctx);
    offlineFaustNotePlans.delete(ctx);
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
