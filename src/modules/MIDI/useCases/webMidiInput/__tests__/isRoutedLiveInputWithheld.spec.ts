import { describe, expect, it } from 'vitest';

import { isRoutedLiveInputWithheld } from '../isRoutedLiveInputWithheld';

import type { Device, Track, TrackStoreState } from '#/modules/Arrangement/stores';

function create_device(input: { id: string; type: string }): Device {
    return {
        id: input.id,
        name: input.type,
        type: input.type,
        bypassed: false,
        parameterValues: {},
    };
}

function create_track(
    input: Partial<Track> & Pick<Track, 'id'> & { parent_id?: string | null; midiOutputTrackId?: string | null }
): Track {
    const { id, parent_id, midiOutputTrackId, ...overrides } = input;
    return {
        id,
        name: id,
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
        parentId: parent_id ?? null,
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
        midiOutputTrackId: midiOutputTrackId ?? null,
        followChordTrack: false,
        ...overrides,
    };
}

function create_track_state(tracks: Track[]): TrackStoreState {
    return { tracks, selectedTrackId: null, ghostClips: [] };
}

describe('isRoutedLiveInputWithheld', () => {
    it.each(['muted', 'disabled'] as const)('withholds a %s source routed through midiOutputTrackId', (field) => {
        const source = create_track({ id: 'source', midiOutputTrackId: 'dest', [field]: true });
        const dest = create_track({ id: 'dest' });

        expect(isRoutedLiveInputWithheld(create_track_state([source, dest]), 'source')).toBe(true);
    });

    it('does not withhold an unrouted source or the destination itself', () => {
        const source = create_track({ id: 'source', muted: true });
        const dest = create_track({ id: 'dest' });

        expect(isRoutedLiveInputWithheld(create_track_state([source, dest]), 'source')).toBe(false);
        expect(isRoutedLiveInputWithheld(create_track_state([source, dest]), 'dest')).toBe(false);
    });

    it('matches scheduler cue-send semantics for routed MIDI and Toaster children', () => {
        const bus = create_track({ id: 'bus-1', kind: 'bus' });
        const prefader_send = [{ busId: 'bus-1', level: 1, preFader: true }];
        const routed_source = create_track({
            id: 'routed-source',
            midiOutputTrackId: 'dest',
            muted: true,
            sends: prefader_send,
        });
        const destination = create_track({ id: 'dest' });
        expect(isRoutedLiveInputWithheld(create_track_state([routed_source, destination, bus]), 'routed-source')).toBe(
            true
        );

        const parent = create_track({ id: 'parent', devices: [create_device({ id: 'toaster-1', type: 'toaster' })] });
        const muted_child = create_track({
            id: 'child',
            parent_id: 'parent',
            muted: true,
            sends: prefader_send,
        });
        expect(isRoutedLiveInputWithheld(create_track_state([parent, muted_child, bus]), 'child')).toBe(false);

        bus.disabled = true;
        expect(isRoutedLiveInputWithheld(create_track_state([parent, muted_child, bus]), 'child')).toBe(true);
    });

    it('withholds an unmuted routed source when its Toaster-child destination is muted', () => {
        const parent = create_track({ id: 'parent', devices: [create_device({ id: 'toaster-1', type: 'toaster' })] });
        const muted_child = create_track({ id: 'child', parent_id: 'parent', muted: true });
        const source = create_track({ id: 'source', midiOutputTrackId: 'child' });

        expect(isRoutedLiveInputWithheld(create_track_state([parent, muted_child, source]), 'source')).toBe(true);
    });

    it('matches the destination child’s pre-fader cue-send semantics', () => {
        const parent = create_track({ id: 'parent', devices: [create_device({ id: 'toaster-1', type: 'toaster' })] });
        const bus = create_track({ id: 'bus-1', kind: 'bus' });
        const muted_child = create_track({
            id: 'child',
            parent_id: 'parent',
            muted: true,
            sends: [{ busId: 'bus-1', level: 1, preFader: true }],
        });
        const source = create_track({ id: 'source', midiOutputTrackId: 'child' });
        const state = create_track_state([parent, muted_child, source, bus]);

        expect(isRoutedLiveInputWithheld(state, 'source')).toBe(false);
        bus.disabled = true;
        expect(isRoutedLiveInputWithheld(state, 'source')).toBe(true);
    });
});
