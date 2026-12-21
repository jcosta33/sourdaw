import { webMidiRuntime } from '../state';

/**
 * Retire every pending native MIDI async flow (replug watcher registration and
 * ticks, direct native opens, and explicit `selectMidiInput` requests) and
 * tear down any registered `midi-ports-changed` listener.
 */
export function retireNativeMidiWork(): void {
    webMidiRuntime.portsListenerGeneration += 1;
    webMidiRuntime.portsChangedUnlisten?.();
    webMidiRuntime.portsChangedUnlisten = null;
    webMidiRuntime.selectionGeneration += 1;
    webMidiRuntime.selectRequestGeneration += 1;
    webMidiRuntime.pendingWatcherSelectionGeneration = null;
}
