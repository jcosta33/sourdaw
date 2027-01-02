import { type Track } from '#/modules/Arrangement/stores';

import { isOfflineInstrumentDevice } from './isOfflineInstrumentDevice';

/** True unity — the identity of the fader, not the default position of one. */
const UNITY_GAIN = 1;
const CENTRE_PAN = 0;

/**
 * What this render does with the target track's own fader and panner.
 *
 * The rule that decides it, stated once here because it was previously answered
 * ad hoc in three places:
 *
 * > A mixer value belongs in the print exactly when the node that applies it
 * > will **not** be applied again afterwards.
 *
 * - `'bake'` — the print is the finished thing (bounce, mixdown). These nodes do
 *   not run again when automation is included, so their values have to be in the
 *   samples or they are lost. When `includeAutomation` is false, the destination
 *   track retains its fader and panner live on replay, so the print is made at
 *   unity (`1`) and centre (`0`).
 * - `'keepLive'` — the print is replayed *through these same nodes* (freeze, or
 *   bounce with an unbaked pre-fader send). Live attaches the frozen buffer to
 *   `preFaderTap` and the mixdown attaches it to the fader node, so both replay
 *   paths run the fader and panner again. Anything baked here is therefore
 *   applied twice.
 *
 * The VCA group master is decided by the same rule and lands the same way — see
 * `resolveContributorVcaMultiplier`, which already excludes the target because
 * its fader stays live. `'keepLive'` is that exclusion extended to the two
 * values that were still being baked.
 */
export type TargetMixerDisposition = 'bake' | 'keepLive';

export type ProjectStripTrackInput = {
    track: Track;
    isTarget: boolean;
    includeInserts: boolean;
    includeAutomation: boolean;
    targetMixer: TargetMixerDisposition;
    keepDevice?: (device: Track['devices'][number]) => boolean;
};

/**
 * Shape the track the *strip* is built from. Only the target honours the bounce
 * options; upstream tracks always render as the session has them, since their
 * contribution is what the target's chain is fed.
 */
export function projectStripTrack({
    track,
    isTarget,
    includeInserts,
    includeAutomation,
    targetMixer,
    keepDevice,
}: ProjectStripTrackInput): Track {
    if (!isTarget) {
        return track;
    }

    let devices = track.devices;
    if (!includeInserts) {
        devices = track.devices.filter(
            (device) => isOfflineInstrumentDevice(device.type) || (keepDevice?.(device) ?? false)
        );
    }

    if (targetMixer === 'keepLive' || !includeAutomation) {
        // Both `keepLive` and `!includeAutomation` leave the destination track's
        // fader and panner live on replay, so the print must be made at unity (1)
        // and centre (0) rather than the default track gain (0.8), which would
        // bake a fixed -1.94 dB attenuation into the audio.
        return { ...track, devices, gain: UNITY_GAIN, pan: CENTRE_PAN };
    }

    return { ...track, devices };
}
