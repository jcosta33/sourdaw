/**
 * Shared generation tokens and listener slot for the native MIDI lifecycle.
 *
 * Kept separate from `state.ts` so teardown and initialization can retire
 * in-flight native enumeration, replug-watcher registration, and port-open
 * flows uniformly without adding new runtime fields to `webMidiRuntime`.
 */
export const nativeMidiLifecycle = {
    portsListenerGeneration: 0,
    portsChangedUnlisten: null as (() => void) | null,
    selectionGeneration: 0,
    selectRequestGeneration: 0,
};
