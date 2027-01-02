import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sidechainStore } from '#/modules/Routing/stores';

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
        sidechainStore.set({ routes: [] });
        vi.mocked(prepareYeastTrackNotes).mockImplementation(async (track): Promise<PreparedYeastTrackNotes> => ({
            yeastDevice: track.devices[0],
            liveYeastNotesByRoute: new Map(),
            trackScopedYeastNoteIds: new Set(),
            processedEvents: [],
            processedEventsByNoteId: new Map(),
            preparedStartup: undefined,
        }));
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

    afterEach(() => {
        sidechainStore.set({ routes: [] });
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

    it('prepares a muted Yeast track with a pre-fader sidechain feed into a live compressor and skips post-fader', async () => {
        const mutedYeastTrack = makeTrack({
            id: 'yeast-muted',
            muted: true,
            devices: [makeYeastDevice('dev-muted')],
            clips: [makeMidiClip({ id: 'clip-muted', trackId: 'yeast-muted' })],
        });
        const targetBass = makeTrack({
            id: 'bass',
            kind: 'audio',
            devices: [
                {
                    id: 'comp-1',
                    name: 'Sidechain',
                    type: 'builtin-sidechain-compressor',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });

        sidechainStore.set({
            routes: [
                {
                    id: 'sc-post',
                    sourceTrackId: 'yeast-muted',
                    targetTrackId: 'bass',
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'post-fader',
                },
            ],
        });
        const postResult = await prepareInitialMidiWindow(
            0,
            4,
            defaultTransportState,
            makeCancellation(),
            makeProgramme([mutedYeastTrack, targetBass])
        );
        expect(postResult?.yeastByTrack.has(mutedYeastTrack.id)).toBe(false);

        sidechainStore.set({
            routes: [
                {
                    id: 'sc-pre',
                    sourceTrackId: 'yeast-muted',
                    targetTrackId: 'bass',
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ],
        });
        const preResult = await prepareInitialMidiWindow(
            0,
            4,
            defaultTransportState,
            makeCancellation(),
            makeProgramme([mutedYeastTrack, targetBass])
        );
        expect(preResult?.yeastByTrack.has(mutedYeastTrack.id)).toBe(true);
    });
});
