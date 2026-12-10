import { createStore } from '#/infra/store/createStore';

/**
 * How many times the session's record of the devices it carries has changed
 * (#7685): the realized chains the engine reported, and the strips the session
 * claimed.
 *
 * `isDeviceCarriedByNativeSession` reads that record, and it changes after the
 * track store does: a chain edit is applied to the engine, awaited, and only
 * then recorded. A reader that resolves which carried device a track's live
 * notes reach therefore has to look again when this moves, not only when the
 * tracks do.
 *
 * A count rather than the record itself, so every change notifies and the
 * record stays private to the session.
 */
export type NativeCarriedChainState = {
    revision: number;
};

export const defaultNativeCarriedChainState: NativeCarriedChainState = {
    revision: 0,
};

export const nativeCarriedChainStore = createStore<NativeCarriedChainState>({
    initialData: defaultNativeCarriedChainState,
});
