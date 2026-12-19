import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { readExplicitProtections } from '../readExplicitProtections';
import { refinementRequestReading } from '../refinementRequestReading';

function createTrack(id: string, name: string, kind = 'audio'): ProjectContextTrack {
    return {
        id,
        name,
        kind,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        frozen: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        outputId: 'master',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        sends: [],
    };
}

const drums = createTrack('track-drums', 'Drums');
const bass = createTrack('track-bass', 'Bass');
const vocals = createTrack('track-vocals', 'Vocals');
const master = createTrack('master', 'Master', 'master');

const context: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 16,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [drums, bass, vocals, master],
    markers: [],
    sections: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};
const bassSelected: ProjectContext = { ...context, selectedTrackId: bass.id };

const CUT = 'turn the Vocals down 3 dB and ';
const REST_IDS = [drums.id, bass.id, master.id];
const GAIN_ACTIONS = refinementRequestReading.operationActions.fader;

function readCore(prompt: string, where: ProjectContext = context) {
    const { unresolved, unreadHeldClauses, protectedTrackIds, protectedControls } = readExplicitProtections(
        prompt,
        where
    );
    return { unresolved, unreadHeldClauses, protectedTrackIds, protectedControls };
}

const NOTHING = { unresolved: [], unreadHeldClauses: [], protectedTrackIds: [], protectedControls: [] };

describe('a protection of the rest of the mix', () => {
    it.each([
        'keep everything else unchanged',
        'keep everything unchanged',
        'keep the rest as it is',
        'keep the rest unchanged',
        'keep the others unchanged',
        'keep the other tracks unchanged',
        'keep every other track unchanged',
        'keep the remaining tracks unchanged',
        'keep anything else unchanged',
        'keep all else unchanged',
        'keep everything else locked',
        'keep everything else as they were',
        'leave everything else alone',
    ])('"%s" protects every track but the request\'s target', (protection) => {
        expect(readCore(`${CUT}${protection}`)).toEqual({ ...NOTHING, protectedTrackIds: REST_IDS });
    });

    it.each([
        'all tracks',
        'all the tracks',
        'every track',
        'each track',
        'all channels',
        'all the channels',
        'every channel',
        'every other channel',
        'the other channels',
        'all the others',
        'all the rest',
        'everyone else',
        'the other ones',
        'the remaining ones',
    ])('"keep %s unchanged" protects every track but the request\'s target', (member) => {
        expect(readCore(`${CUT}keep ${member} unchanged`)).toEqual({ ...NOTHING, protectedTrackIds: REST_IDS });
    });

    it.each(['all tracks', 'every channel', 'all the rest', 'everyone else', 'the other ones'])(
        'reports "keep %s unchanged" unresolved when the request names no target',
        (member) => {
            expect(readCore(`make it louder and keep ${member} unchanged`)).toEqual({
                ...NOTHING,
                unresolved: [member],
            });
        }
    );

    it('protects the same tracks when the protection comes first', () => {
        expect(readCore('keep everything else unchanged and turn the Vocals down 3 dB')).toEqual({
            ...NOTHING,
            protectedTrackIds: REST_IDS,
        });
    });

    it.each(['keep the faders of the rest unchanged', 'keep the fader of everything else unchanged'])(
        '"%s" protects only the gain operations of every other track',
        (protection) => {
            expect(readCore(`${CUT}${protection}`)).toEqual({
                ...NOTHING,
                protectedControls: REST_IDS.map((trackId) => ({ trackId, actionTypes: [...GAIN_ACTIONS] })),
            });
        }
    );

    it.each(['make it louder and keep everything else unchanged', 'make it louder and keep everything unchanged'])(
        'reports "%s" unresolved when the request names no target',
        (prompt) => {
            const [phrase] = readExplicitProtections(prompt, context).unresolved;

            expect(phrase).toMatch(/^everything(?: else)?$/u);
            expect(readCore(prompt)).toEqual({ ...NOTHING, unresolved: [phrase] });
        }
    );

    it('leaves a quality of the rest inert', () => {
        expect(readCore(`${CUT}keep everything balanced`)).toEqual(NOTHING);
        expect(readCore(`${CUT}keep everything else punchy`)).toEqual(NOTHING);
    });
});

describe('a refinement reading with readsRestOfMix false', () => {
    it.each(['everything else', 'the rest', 'all tracks', 'every other channel'])(
        'leaves "keep %s unchanged" inert',
        (member) => {
            const reading = readExplicitProtections(`${CUT}keep ${member} unchanged`, context, {
                readsRestOfMix: false,
            });

            expect(reading.unresolved).toEqual([]);
            expect(reading.protectedTrackIds).toEqual([]);
        }
    );

    it('still reports a plural pronoun unresolved', () => {
        expect(
            readExplicitProtections(`${CUT}keep them unchanged`, context, { readsRestOfMix: false }).unresolved
        ).toEqual(['them']);
    });
});

describe('a protection of a plural pronoun or quantifier', () => {
    it.each([
        'them',
        'these',
        'those',
        'both',
        'all',
        'they',
        'all of them',
        'all of these',
        'all of those',
        'them all',
        'each of them',
        'every one of them',
        'these tracks',
        'those tracks',
        'these channels',
        'those channels',
        'these ones',
        'those ones',
        'both of them',
        'both of these',
        'both of those',
        'the two of them',
        'these two',
        'those two',
        'these three',
        'those three',
    ])('reports "keep %s unchanged" unresolved and binds nothing', (member) => {
        expect(readCore(`${CUT}keep ${member} unchanged`)).toEqual({ ...NOTHING, unresolved: [member] });
        expect(readCore(`${CUT}keep ${member} unchanged`, bassSelected)).toEqual({
            ...NOTHING,
            unresolved: [member],
        });
    });

    it.each(['keep them locked', 'keep them as they were', 'keep them safe'])(
        'reads the held variant "%s" as unresolved',
        (protection) => {
            expect(readCore(`${CUT}${protection}`).unresolved).toEqual(['them']);
            expect(readCore(`${CUT}${protection}`).protectedTrackIds).toEqual([]);
        }
    );

    it('reports the controls of a pronoun unresolved too', () => {
        expect(readCore(`${CUT}keep the faders of them unchanged`).unresolved).toHaveLength(1);
        expect(readCore(`${CUT}keep their faders unchanged`).unresolved).toHaveLength(1);
    });

    it('leaves a quality of a pronoun inert', () => {
        expect(readCore(`${CUT}keep them punchy`)).toEqual(NOTHING);
    });
});

describe('a protection of the selected tracks', () => {
    it.each([
        'keep the selected tracks unchanged',
        'keep the selected tracks as they are',
        'keep the selected tracks safe',
        'keep the selected channels unchanged',
        'keep the selected ones unchanged',
    ])('"%s" protects the one selected track', (protection) => {
        expect(readCore(`${CUT}${protection}`, bassSelected)).toEqual({ ...NOTHING, protectedTrackIds: [bass.id] });
    });

    it('reports the selected tracks unresolved with nothing selected, as the singular does', () => {
        const singular = readCore(`${CUT}keep the selected track unchanged`);
        const plural = readCore(`${CUT}keep the selected tracks unchanged`);

        expect(singular.unresolved).toHaveLength(1);
        expect(plural).toEqual({ ...NOTHING, unresolved: [plural.unresolved[0]] });
        expect(plural.unresolved[0]).toContain('selected tracks');
    });
});
