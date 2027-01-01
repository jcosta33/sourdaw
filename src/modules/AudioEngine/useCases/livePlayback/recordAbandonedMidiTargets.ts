import { type AudioGraphDeviceTarget } from '../../models/AudioGraphBackend';

import { nativeLiveMidiWriter, type LiveMidiWriterTarget } from './nativeLiveMidiWriterState';

function targetKey(target: AudioGraphDeviceTarget): string {
    return `${target.trackId}::${target.deviceId}`;
}

/**
 * Mark every outgoing target an incoming pass does not renew as owed a clear,
 * and clear the mark from every target the incoming pass renews.
 */
export function recordAbandonedMidiTargets(
    outgoing: readonly LiveMidiWriterTarget[],
    incoming: readonly LiveMidiWriterTarget[]
): void {
    const incomingKeys = new Set(incoming.map((slot) => targetKey(slot.target)));
    for (const slot of outgoing) {
        const key = targetKey(slot.target);
        if (incomingKeys.has(key)) {
            continue;
        }
        nativeLiveMidiWriter.owedClears.set(key, slot.target);
    }
    for (const slot of incoming) {
        nativeLiveMidiWriter.owedClears.delete(targetKey(slot.target));
    }
}
