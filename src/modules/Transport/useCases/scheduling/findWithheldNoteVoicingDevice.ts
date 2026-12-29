import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';
import { findPadOutputHost } from '#/modules/AudioEngine/useCases';

import { resolvePlaybackNoteReceiver } from './resolvePlaybackNoteReceiver';

// A Toaster child's notes go to its parent's kit, whatever else the parent's
// chain holds; only this parent arm looks for a toaster outside the receiver.
export function findToasterDevice<TDevice extends { type: string }>(devices: readonly TDevice[]): TDevice | undefined {
    return findPadOutputHost(devices);
}

/**
 * The node-backed device on this rack that would voice the track's notes.
 *
 * It is the track's receiving instrument (`resolvePlaybackNoteReceiver`, the
 * first note-accepting instrument in chain order) when that instrument needs a
 * node: a Toaster, a worklet synth or a Faust instrument. A device further back
 * is never in the note's signal path, so it must not answer questions about the
 * device it does not stand in for.
 *
 * Effects never answer. A MIDI track whose rack holds only effects is *supposed*
 * to reach the builtin fallback synth, so letting an effect answer would invent
 * a new defect rather than fix one — the same MD-4 shape `acceptsNotes` prevents
 * offline.
 *
 * A drum kit or built-in synth receiver answers nothing: both are voiced without
 * a node, so admission of a node never decides whether they sound. Whether
 * admission should gate sample kits at all is a separate question about a
 * separate mechanism.
 *
 * Resolved without consulting `strip.deviceNodes`, which is what keeps this
 * answerable for a device that has no node. When the receiver's node is missing
 * for an environment reason, the note loop reaches the fallback synth, which is
 * the behaviour we intend to keep.
 */
function resolveNoteVoicingDevice<TDevice extends { type: string }>(devices: readonly TDevice[]): TDevice | undefined {
    const receiver = resolvePlaybackNoteReceiver(devices);
    if (!receiver || receiver.kind === 'drum' || receiver.kind === 'builtin-synth') {
        return undefined;
    }
    return receiver.device;
}

type NoteVoicingLookupTrack = {
    id: string;
    parentId?: string | null;
    devices: readonly { type: string }[];
};

/**
 * The device that would voice this track's notes, when the build refuses to
 * provide it.
 *
 * Asked of release admission rather than of `strip.deviceNodes`, and the
 * difference is the whole point. A node can be missing because the device is
 * withheld or because it failed to construct for an environment reason — a
 * missing wasm asset, an unavailable worklet — and those two must not share an
 * outcome. A runtime failure keeps the behaviour it has always had, including
 * the fallback synth, because the device was supposed to work and the user can
 * fix it. A withheld device is never going to work in this build, so voicing
 * its part on a sawtooth misrepresents the project every time it is played.
 *
 * It takes the track rather than a device list because for one topology the
 * voicing device is not on the track at all. A toaster child's notes are
 * dispatched to the *parent's* toaster device — the note loop reassigns
 * `toasterOwnerTrack` to `track.parentId` — so a lookup over `track.devices`
 * alone would answer "nothing withheld" for a child under a withheld toaster
 * and hand its part straight to the fallback synth. That is the defect this
 * whole guard exists to close, so it must not survive in a corner of it.
 *
 * The track's own devices are asked first, and the parent only if they answer
 * nothing.
 *
 * **A result here is not a claim that the track is silent.** It names the
 * withheld device the track would otherwise have been voiced on, and its only
 * sanctioned use is the terminal fallback branch: suppressing the builtin synth
 * and the `getSynthParamsForTrack` call that configures it. Do not read it as
 * audibility anywhere else, because for one topology the track sounds with this
 * set — a child whose own rack holds a withheld instrument, under a parent
 * carrying an *admitted* toaster with a live node. The own arm returns the
 * child's device, but the dispatch gives the parent's toaster precedence over
 * the child's whole rack: the parent branch reassigns `toasterDevice`, and both
 * the worklet and Faust categories are gated on `!toasterRoute`. So the notes
 * audibly reach the toaster while this reports a withheld device.
 *
 * That is the right sound — the toaster is what the dispatch selects — and it is
 * harmless today only because both consumers sit on a branch the toaster route
 * preempts. A second consumer that treats this as "the track is silent", a
 * warning or a freeze refusal, would be wrong about exactly that track. Such a
 * consumer needs the dispatch's precedence, not this flag.
 */
export function findWithheldNoteVoicingDevice(
    track: NoteVoicingLookupTrack,
    tracks: readonly NoteVoicingLookupTrack[]
): { type: string } | undefined {
    // The device the dispatch would actually select — not whichever withheld
    // device happens to be findable. Asking the second question suppresses the
    // fallback over a device that was never going to be reached, which takes an
    // admitted instrument that merely failed to construct and strips it of the
    // fallback this guard exists to preserve for it.
    const own = resolveNoteVoicingDevice(track.devices);
    if (own && !isDeviceReleaseAdmitted(own.type)) {
        return own;
    }
    if (!track.parentId) {
        return undefined;
    }
    // Mirrors the note loop's own parent resolution: a parent counts as the
    // owner only when it actually carries a toaster device.
    const parentTrack = tracks.find((candidate) => candidate.id === track.parentId);
    const parentToaster = parentTrack ? findToasterDevice(parentTrack.devices) : undefined;
    if (!parentToaster || isDeviceReleaseAdmitted(parentToaster.type)) {
        return undefined;
    }
    return parentToaster;
}
