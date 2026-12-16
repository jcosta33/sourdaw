import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState } from '../../../models/TransportState';
import { prepareInitialMidiWindow } from '../prepareInitialMidiWindow';
import { prepareYeastTrackNotes, type PreparedYeastTrackNotes } from '../prepareYeastTrackNotes';

import type { Clip, Device, Track, trackStore } from '#/modules/Arrangement/stores';
import type { midiStore } from '#/modules/MIDI/stores';
import type { tempoMapStore } from '../../../stores/tempoMapStore';
import type { SchedulerCancellation } from '../schedulerCancellation';

vi.mock('../prepareYeastTrackNotes', () => ({
    prepareYeastTrackNotes: vi.fn(),
}));

vi.mock('../resolveMidiWindowClips', () => ({
    resolveMidiWindowClips: vi.fn((track: Track) =>
        track.clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            sourceStartBeat: clip.startBeat,
        }))
    ),
}));

function makeYeastDevice(id = 'yeast-1'): Device {
    return {
        id,
        name: 'Yeast',
        type: 'yeast',
        bypassed: false,
        parameterValues: {},
    };
}

function makeMidiClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip 1',
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
        loopEnabled: false,
        ...overrides,
    };
}

function makeTrack(overrides: Partial<Track> = {}): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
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

function makeCancellation(): SchedulerCancellation {
    return {
        generation: 1,
        discontinuityEpoch: 1,
        isCurrent: () => true,
        yeastRouteLineage: new Map(),
    };
}

function makeProgramme(tracks: Track[]) {
    return {
        trackState: { tracks } as NonNullable<(typeof trackStore)['value']>,
        midiState: {
            probabilitySeed: 1,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        } as unknown as NonNullable<(typeof midiStore)['value']>,
        tempoState: { changes: [] } as NonNullable<(typeof tempoMapStore)['value']>,
        isCurrent: () => true,
    };
}

describe('prepareInitialMidiWindow', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(prepareYeastTrackNotes).mockImplementation(
            async (
                track,
                _clips,
                _midi,
                _from,
                _to,
                _changes,
                _transport,
                _cancel,
                yeastDeviceOverride
            ): Promise<PreparedYeastTrackNotes> => ({
                yeastDevice: yeastDeviceOverride ?? track.devices[0],
                liveYeastNotesByRoute: new Map(),
                trackScopedYeastNoteIds: new Set(),
            })
        );
    });

    it('skips a disabled unmuted MIDI track with a Yeast device while preparing an enabled Yeast track', async () => {
        const disabledTrack = makeTrack({
            id: 'yeast-disabled',
            disabled: true,
            muted: false,
            devices: [makeYeastDevice('dev-disabled')],
            clips: [makeMidiClip({ id: 'clip-disabled', trackId: 'yeast-disabled' })],
        });
        const enabledTrack = makeTrack({
            id: 'yeast-enabled',
            disabled: false,
            muted: false,
            devices: [makeYeastDevice('dev-enabled')],
            clips: [makeMidiClip({ id: 'clip-enabled', trackId: 'yeast-enabled' })],
        });

        const result = await prepareInitialMidiWindow(
            0,
            4,
            defaultTransportState,
            makeCancellation(),
            makeProgramme([disabledTrack, enabledTrack])
        );

        expect(result).not.toBeNull();
        expect(result?.yeastByTrack.has(disabledTrack.id)).toBe(false);
        expect(result?.yeastByTrack.has(enabledTrack.id)).toBe(true);
        expect(prepareYeastTrackNotes).toHaveBeenCalledTimes(1);
        expect(vi.mocked(prepareYeastTrackNotes).mock.calls[0]?.[0].id).toBe(enabledTrack.id);
    });

    it('skips a muted Yeast track whose pre-fader send targets a disabled bus, and prepares when the bus is enabled', async () => {
        const mutedYeastTrack = makeTrack({
            id: 'yeast-muted',
            disabled: false,
            muted: true,
            sends: [{ busId: 'bus-1', level: 1, preFader: true }],
            devices: [makeYeastDevice('dev-muted')],
            clips: [makeMidiClip({ id: 'clip-muted', trackId: 'yeast-muted' })],
        });
        const disabledBus = makeTrack({
            id: 'bus-1',
            kind: 'bus',
            disabled: true,
            muted: false,
        });

        const disabledResult = await prepareInitialMidiWindow(
            0,
            4,
            defaultTransportState,
            makeCancellation(),
            makeProgramme([disabledBus, mutedYeastTrack])
        );

        expect(disabledResult).not.toBeNull();
        expect(disabledResult?.yeastByTrack.has(mutedYeastTrack.id)).toBe(false);
        expect(prepareYeastTrackNotes).not.toHaveBeenCalled();

        const enabledBus = makeTrack({
            id: 'bus-1',
            kind: 'bus',
            disabled: false,
            muted: false,
        });

        const enabledResult = await prepareInitialMidiWindow(
            0,
            4,
            defaultTransportState,
            makeCancellation(),
            makeProgramme([enabledBus, mutedYeastTrack])
        );

        expect(enabledResult).not.toBeNull();
        expect(enabledResult?.yeastByTrack.has(mutedYeastTrack.id)).toBe(true);
        expect(prepareYeastTrackNotes).toHaveBeenCalledTimes(1);
        expect(vi.mocked(prepareYeastTrackNotes).mock.calls[0]?.[0].id).toBe(mutedYeastTrack.id);
    });

    it('prepares a routed MIDI source track using its destination Yeast device when destination is active', async () => {
        const destYeast = makeYeastDevice('yeast-dest');
        const sourceTrack = makeTrack({
            id: 'src-track',
            midiOutputTrackId: 'dest-track',
            devices: [],
            clips: [makeMidiClip({ id: 'clip-src', trackId: 'src-track' })],
        });
        const mutedSourceTrack = makeTrack({
            id: 'src-muted',
            muted: true,
            midiOutputTrackId: 'dest-track',
            devices: [],
            clips: [makeMidiClip({ id: 'clip-muted-src', trackId: 'src-muted' })],
        });
        const destTrack = makeTrack({
            id: 'dest-track',
            devices: [destYeast],
            clips: [],
        });

        const result = await prepareInitialMidiWindow(
            0,
            4,
            defaultTransportState,
            makeCancellation(),
            makeProgramme([sourceTrack, mutedSourceTrack, destTrack])
        );

        expect(result).not.toBeNull();
        expect(result?.yeastByTrack.get('src-track')?.yeastDevice).toBe(destYeast);
        expect(result?.yeastByTrack.has('src-muted')).toBe(false);
        expect(prepareYeastTrackNotes).toHaveBeenCalledTimes(1);
        expect(vi.mocked(prepareYeastTrackNotes).mock.calls[0]?.[8]).toBe(destYeast);
    });
});
