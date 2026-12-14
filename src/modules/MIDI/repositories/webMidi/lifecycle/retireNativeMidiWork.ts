import { nativeMidiLifecycle } from './nativeLifecycleState';

/**
 * Retire every pending native MIDI async flow (replug watcher registration and
 * ticks, direct native opens, and explicit `selectMidiInput` requests) and
 * tear down any registered `midi-ports-changed` listener.
 */
export function retireNativeMidiWork(): void {
    nativeMidiLifecycle.portsListenerGeneration += 1;
    nativeMidiLifecycle.portsChangedUnlisten?.();
    nativeMidiLifecycle.portsChangedUnlisten = null;
    nativeMidiLifecycle.selectionGeneration += 1;
    nativeMidiLifecycle.selectRequestGeneration += 1;
}
