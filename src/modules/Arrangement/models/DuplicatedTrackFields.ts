import { type Device, type MidiFxDevice, type Track, type TrackAlternative } from './Track';

type DuplicatedTrackCopies = {
    devices: Device[];
    midiFx: MidiFxDevice[];
    alternatives: TrackAlternative[];
    activeAlternativeId: string;
};

/**
 * The one law for what a duplicate takes from its source: gain, pan, color, height, sends, routing, notes and
 * the supplied device, MIDI FX and alternative copies. Every other field keeps the new track's default. The
 * duplicate use case writes the executed copy through it and the batch planner plans the copy
 * through it, so the plan cannot drift from execution.
 */
export function applyDuplicatedTrackFields(base: Track, source: Track, copies: DuplicatedTrackCopies): Track {
    return {
        ...base,
        gain: source.gain,
        pan: source.pan,
        color: source.color,
        height: source.height,
        devices: copies.devices,
        midiFx: copies.midiFx,
        sends: [...source.sends],
        alternatives: copies.alternatives,
        activeAlternativeId: copies.activeAlternativeId,
        clips: copies.alternatives.find((alt) => alt.id === copies.activeAlternativeId)?.clips ?? [],
        vcaGroupId: source.vcaGroupId,
        outputId: source.outputId,
        midiOutputTrackId: source.midiOutputTrackId,
        followChordTrack: source.followChordTrack,
        notes: source.notes,
    };
}
