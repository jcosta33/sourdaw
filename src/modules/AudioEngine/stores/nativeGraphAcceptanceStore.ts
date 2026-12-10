import { createStore } from '#/infra/store/createStore';

/**
 * How many graph batches the native live session's engine has accepted
 * (#7685), from any source: a topology edit, a transport move, a live message.
 *
 * The engine refuses graph writers for a while (a plugin detector busy, a
 * lease or correlation refusal) and then takes them again. A reader holding a
 * message the engine refused, such as the input's owed release of a held pedal
 * or wheel, looks again when this moves: an accepted batch means the cause has
 * cleared, so it need not wait for the player's next message.
 *
 * A count rather than the batch, so every acceptance notifies and the batch
 * stays private to the session.
 */
export type NativeGraphAcceptanceState = {
    revision: number;
};

export const defaultNativeGraphAcceptanceState: NativeGraphAcceptanceState = {
    revision: 0,
};

export const nativeGraphAcceptanceStore = createStore<NativeGraphAcceptanceState>({
    initialData: defaultNativeGraphAcceptanceState,
});
