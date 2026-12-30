import { describe, expect, it } from 'vitest';

import { isRoutedLiveInputWithheld } from '../isRoutedLiveInputWithheld';

import type { Track, TrackStoreState } from '#/modules/Arrangement/stores';

function track(overrides: Partial<Track> & { id: string }): Track {
    return {
        name: overrides.id,
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        ...overrides,
    };
}

function state(tracks: Track[]): TrackStoreState {
    return { tracks, selectedTrackId: tracks[0]?.id ?? null, ghostClips: [] };
}

const preFaderSend = { busId: 'bus', preFader: true, level: 1 };

describe('isRoutedLiveInputWithheld', () => {
    it('lets an unrouted audible source voice its own strip', () => {
        expect(isRoutedLiveInputWithheld(state([track({ id: 'source' })]), 'source')).toBe(false);
    });

    it('does not treat an unrouted source mute as a routed-voice gate', () => {
        expect(isRoutedLiveInputWithheld(state([track({ id: 'source', muted: true })]), 'source')).toBe(false);
    });

    it('withholds a routed source that becomes muted', () => {
        const tracks = [
            track({ id: 'source', muted: true, midiOutputTrackId: 'destination' }),
            track({ id: 'destination' }),
        ];
        expect(isRoutedLiveInputWithheld(state(tracks), 'source')).toBe(true);
    });

    it('withholds a routed source that becomes disabled', () => {
        const tracks = [
            track({ id: 'source', disabled: true, midiOutputTrackId: 'destination' }),
            track({ id: 'destination' }),
        ];
        expect(isRoutedLiveInputWithheld(state(tracks), 'source')).toBe(true);
    });

    it('withholds a routed source while its destination is muted', () => {
        const tracks = [
            track({ id: 'source', midiOutputTrackId: 'destination' }),
            track({ id: 'destination', muted: true }),
        ];
        expect(isRoutedLiveInputWithheld(state(tracks), 'source')).toBe(true);
    });

    it('withholds a routed source while its destination is disabled', () => {
        const tracks = [
            track({ id: 'source', midiOutputTrackId: 'destination' }),
            track({ id: 'destination', disabled: true }),
        ];
        expect(isRoutedLiveInputWithheld(state(tracks), 'source')).toBe(true);
    });

    it('keeps the scheduler cue-send exception on a muted routed destination', () => {
        const tracks = [
            track({ id: 'source', midiOutputTrackId: 'destination' }),
            track({ id: 'destination', muted: true, sends: [preFaderSend] }),
            track({ id: 'bus', kind: 'bus' }),
        ];
        expect(isRoutedLiveInputWithheld(state(tracks), 'source')).toBe(false);
    });

    it('withholds when the cue-send bus is itself disabled', () => {
        const tracks = [
            track({ id: 'source', midiOutputTrackId: 'destination' }),
            track({ id: 'destination', muted: true, sends: [preFaderSend] }),
            track({ id: 'bus', kind: 'bus', disabled: true }),
        ];
        expect(isRoutedLiveInputWithheld(state(tracks), 'source')).toBe(true);
    });
});
