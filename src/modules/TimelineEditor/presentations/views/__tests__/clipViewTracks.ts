import { type Clip, type Track } from '../../../models/TrackViewTypes';

export const makeClip = ({
    id,
    name,
    type,
    audioBufferId,
    trackId,
}: {
    id: string;
    name: string;
    type: 'audio' | 'midi';
    audioBufferId?: string;
    trackId?: string;
}): Clip => ({
    id,
    trackId: trackId ?? 'track-1',
    name,
    startBeat: 0,
    endBeat: 4,
    type,
    audioBufferId,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#7c3aed',
    locked: false,
    muted: false,
});

export const makeTrack = ({ id, kind, clips }: { id: string; kind: Track['kind']; clips: Clip[] }): Track => ({
    id,
    name: `Track ${id}`,
    kind,
    muted: false,
    soloed: false,
    armed: false,
    gain: 1,
    pan: 0,
    color: '#7c3aed',
    clips,
    devices: [],
    midiFx: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 64,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'main',
    alternatives: [],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
});
