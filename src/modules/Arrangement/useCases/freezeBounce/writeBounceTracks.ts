import { type RetiredTakeLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type Clip, type Track } from '../../models/Track';
import { trackStore, type TrackStoreState } from '../../stores/trackStore';
import { removeTakesForClips } from '../comping/removeTakesForClips';

import { commitMixerAutomation, type CommittedMixerAutomation } from './commitMixerAutomation';
import { copyTrackMixerAutomation, type CopiedMixerAutomation } from './copyTrackMixerAutomation';

/** Fader position of a track whose mixer moves now live in its bounced samples. */
const COMMITTED_FADER_GAIN = 1;
/** Pan position of a track whose mixer moves now live in its bounced samples. */
const COMMITTED_PAN = 0;

export type WriteBounceOptions = {
    destination: 'new-track' | 'replace';
    includeInserts: boolean;
    includeSends: boolean;
    ownsTakeRetirement: boolean;
};

export type WriteBounceInput = {
    freshState: TrackStoreState;
    targetTrackIndex: number;
    targetTrack: Track;
    bouncedClip: Clip;
    options: WriteBounceOptions;
    commitsMixer: boolean;
};

export type WriteBounceResult = {
    tracksAfter: Track[];
    writtenTrack: Track;
    insertedTrack?: Track;
    committedMixerAutomation: CommittedMixerAutomation | null;
    copiedMixerAutomation: CopiedMixerAutomation | null;
    replacedClipIds: string[];
    retiredTakeLanes: readonly RetiredTakeLaneSnapshot[];
};

function writeReplacedBounceTrack({
    freshState,
    targetTrack,
    bouncedClip,
    options,
    commitsMixer,
}: WriteBounceInput): WriteBounceResult {
    const replacedClipIds = targetTrack.clips.map((clip) => clip.id);
    const replacedTrack: Track = {
        ...targetTrack,
        clips: [bouncedClip],
        devices: options.includeInserts ? [] : targetTrack.devices,
        sends: options.includeSends ? [] : targetTrack.sends,
        gain: commitsMixer ? COMMITTED_FADER_GAIN : targetTrack.gain,
        pan: commitsMixer ? COMMITTED_PAN : targetTrack.pan,
    };
    const tracks = freshState.tracks.map((candidate) => (candidate.id === targetTrack.id ? replacedTrack : candidate));
    trackStore.set({ ...freshState, tracks });
    const retiredTakeLanes = options.ownsTakeRetirement ? removeTakesForClips(replacedClipIds) : [];
    const committedMixerAutomation = commitsMixer ? commitMixerAutomation(targetTrack.id) : null;
    return {
        tracksAfter: structuredClone(trackStore.value?.tracks ?? []),
        writtenTrack: replacedTrack,
        committedMixerAutomation,
        copiedMixerAutomation: null,
        replacedClipIds,
        retiredTakeLanes,
    };
}

function writeNewBounceTrack({
    freshState,
    targetTrackIndex,
    targetTrack,
    bouncedClip,
    options,
    commitsMixer,
}: WriteBounceInput): WriteBounceResult {
    const altId = `alt-bounce-${crypto.randomUUID().slice(0, 8)}`;
    const newTrack: Track = {
        ...targetTrack,
        id: bouncedClip.trackId,
        name: `${targetTrack.name} (bounce)`,
        kind: 'audio',
        clips: [bouncedClip],
        devices: options.includeInserts ? [] : targetTrack.devices,
        sends: options.includeSends ? [] : targetTrack.sends,
        gain: commitsMixer ? COMMITTED_FADER_GAIN : targetTrack.gain,
        pan: commitsMixer ? COMMITTED_PAN : targetTrack.pan,
        frozen: false,
        freezeState: { status: 'unfrozen' },
        alternatives: [{ id: altId, name: 'Bounced', clips: [bouncedClip] }],
        activeAlternativeId: altId,
    };

    const mutedSourceTrack: Track = {
        ...targetTrack,
        clips: targetTrack.clips.map((clip) => (clip.muted ? clip : { ...clip, muted: true })),
    };

    const tracks = [...freshState.tracks];
    tracks[targetTrackIndex] = mutedSourceTrack;
    tracks.splice(targetTrackIndex + 1, 0, newTrack);
    trackStore.set({ ...freshState, tracks });
    const copiedMixerAutomation = commitsMixer ? null : copyTrackMixerAutomation(targetTrack.id, newTrack.id);
    return {
        tracksAfter: structuredClone(trackStore.value?.tracks ?? []),
        writtenTrack: newTrack,
        insertedTrack: newTrack,
        committedMixerAutomation: null,
        copiedMixerAutomation,
        replacedClipIds: [],
        retiredTakeLanes: [],
    };
}

export function writeBounceTracks(input: WriteBounceInput): WriteBounceResult {
    if (input.options.destination === 'replace') {
        return writeReplacedBounceTrack(input);
    }
    return writeNewBounceTrack(input);
}
