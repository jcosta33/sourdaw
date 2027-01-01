import { isBuiltinSynthDevice, isDrumDevice } from '../../models/NoteInputKindByDeviceType';

/**
 * Device types that legitimately contribute no node to the offline device
 * chain, because some *other* offline path renders them.
 *
 * This predicate is a load-bearing exemption from "an unbuildable device fails
 * the export", so it must name the same device families the schedulers do —
 * exactly, not approximately. The drum and synth families come straight from
 * the note-input table, the same answers the live and offline schedulers
 * select on, so there is only one list to keep in agreement. The offline
 * scheduler, `scheduleTrackClips`, resolves a drum kit through
 * `getDrumKitDefByIndex`.
 *
 * Anything that is *not* one of those families needs an individual entry below,
 * stating which code path renders it. There is deliberately no wildcard and no
 * "starts with builtin-" catch-all: a builtin that renders through the device
 * chain must not be silently exempted.
 */
/**
 * Individually declared node-less types, keyed by device type, valued by the
 * offline path that renders them instead of the device chain. Exported so a
 * guard can require every exemption to name a renderer — an exempted id
 * nothing voices renders nowhere at all.
 */
export const DECLARED_NODELESS_OFFLINE_RENDERERS: Readonly<Record<string, string>> = {
    // Yeast is a MIDI FX rack: it transforms notes and produces no audio.
    // `scheduleTrackClips` discovers it on `track.devices` and routes the
    // track's notes through `projectOfflineYeastTrackNotes`, so it must be
    // absent from the audio chain rather than merely tolerated in it.
    yeast: 'scheduleTrackClips → projectOfflineYeastTrackNotes (MIDI only, emits no audio)',
};

/**
 * True when this device type is rendered offline by a path other than the
 * device chain, and its absence from the chain is therefore correct.
 */
export function isNodelessOfflineDeviceType(deviceType: string): boolean {
    // Voiced by `scheduleTrackClips → scheduleNoteOffline`, parameterised from
    // `getSynthParamsFromDevices`, which selects on this same predicate.
    if (isBuiltinSynthDevice(deviceType)) {
        return true;
    }
    // Voiced by `scheduleTrackClips` through `scheduleKitNote` /
    // `scheduleDrumKitNote`, which between them cover all three arms.
    if (isDrumDevice(deviceType)) {
        return true;
    }
    return Object.hasOwn(DECLARED_NODELESS_OFFLINE_RENDERERS, deviceType);
}
