import { offlineFaustNotePlans } from './offlineFaustNotePlans';

type NoteAdmissionCancel = {
    isCancelled: () => boolean;
    createCancelError: () => Error;
};

export function prepareOfflineFaustNotes(
    ctx: OfflineAudioContext,
    cancelSource: NoteAdmissionCancel
): Promise<void> | undefined {
    const plans = offlineFaustNotePlans.get(ctx);
    if (plans === undefined || plans.size === 0) {
        return undefined;
    }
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
