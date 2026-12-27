/**
 * The one listener told that the live input was reset: the single slot
 * `notifyInputReset` calls. The repository only reports the fact; what to do
 * about it is the registering use case's decision.
 */
export const inputResetListenerState: { listener: (() => void) | null } = {
    listener: null,
};
