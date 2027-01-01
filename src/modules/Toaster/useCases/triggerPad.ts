import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { getAllTracks } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip, readSoloWithheldPadIndexes } from '#/modules/AudioEngine/useCases';

export type LivePadLock = { readonly name: 'tune' | 'decay' | 'filterCutoff'; readonly value: number };

export function triggerToasterPad(
    deviceId: string,
    padIndex: number,
    velocity: number = 100,
    lock?: LivePadLock
): void {
    let trackId: string;
    if (lock) {
        const target = resolveEligibleDeviceWriteTarget(deviceId);
        if (target.status !== 'eligible') {
            return;
        }
        trackId = target.trackId;
    } else {
        const toasterTrack = getAllTracks().find((t) => t.devices.some((d) => d.id === deviceId));
        if (!toasterTrack) {
            return;
        }
        trackId = toasterTrack.id;
    }

    const stripRef = ensureTrackStrip(trackId);
    const dn = stripRef.deviceNodes.find((d) => d.deviceId === deviceId);
    if (dn?.toasterControls && !readSoloWithheldPadIndexes(deviceId).has(padIndex)) {
        if (lock) {
            if (!dn.toasterControls.ready) {
                return;
            }
            // Frame zero dispatches immediately on receipt, rather than entering the future-event queue.
            dn.toasterControls.scheduleHit({ pad: padIndex, velocity, sampleFrame: 0, padParams: [lock] });
        } else {
            dn.toasterControls.noteOn(padIndex, velocity);
        }
    }
}
