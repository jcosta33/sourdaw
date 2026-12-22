import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { readExplicitProtections } from '../readExplicitProtections';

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
const GAIN_ACTIONS = ['setTrackGain'];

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

    // With no named target nothing says what "else" leaves out, so the request reads as before (#8573).
    it.each([
        'keep everything else unchanged',
        'keep all tracks unchanged',
        'keep every channel unchanged',
        'keep all the rest unchanged',
        'keep everyone else unchanged',
        'keep the other ones unchanged',
        'keep everything else exactly as it is',
        'keep them unchanged',
        'keep both unchanged',
        'keep each one unchanged',
        'leave everything but Bass alone',
    ])('reads nothing from "%s" when the request names no target', (protection) => {
        for (const prompt of [`make it louder and ${protection}`, `set the tempo to 90 bpm, ${protection}`]) {
            expect(readCore(prompt)).toEqual(NOTHING);
            expect(readCore(prompt, bassSelected)).toEqual(NOTHING);
        }
    });

    it('still refuses the held pronoun clause it could not read with no named target', () => {
        const read = readCore('set the tempo to 90 bpm and keep them locked');

        expect(read.unreadHeldClauses).toEqual(['keep them locked']);
        expect(read.unresolved).toEqual([]);
    });

    it('counts the owner of a named clip as a target of the rest of the mix', () => {
        const loop = { id: 'clip-loop', name: 'Loop', type: 'midi' as const, startBeat: 0, endBeat: 8, noteCount: 4 };
        const withLoop = { ...context, tracks: [drums, { ...bass, clipCount: 1, clips: [loop] }, vocals, master] };

        expect(readCore(`${CUT}set note velocities in Loop to 96, keep everything else unchanged`, withLoop)).toEqual({
            ...NOTHING,
            protectedTrackIds: [drums.id, master.id],
        });
    });

    it('protects the rest when a lane shares its name with a control the change states', () => {
        const lane = {
            id: 'lane-volume',
            trackId: bass.id,
            parameterId: 'gain',
            name: 'Volume',
            enabled: true,
            minValue: 0,
            maxValue: 1,
            points: [],
        };
        const prompt = 'turn the Vocals volume down 3 dB, keep everything else unchanged';

        expect(readCore(prompt, { ...context, automationLanes: [lane] })).toEqual({
            ...NOTHING,
            protectedTrackIds: REST_IDS,
        });
    });

    it.each([
        'keep everything else unchanged except Bass',
        'keep everything else unchanged except the Bass',
        'keep everything else unchanged, but not Bass',
    ])('leaves the Bass out of the rest in "%s"', (protection) => {
        expect(readCore(`${CUT}${protection}`)).toEqual({ ...NOTHING, protectedTrackIds: [drums.id, master.id] });
    });

    it.each(['keep everything but the bass, be subtle', 'keep all tracks but Bass the same distance apart'])(
        'reads "%s" as before',
        (protection) => {
            expect(readCore(`${CUT}${protection}`)).toEqual(NOTHING);
        }
    );

    // With no opening words the reader cannot tell which part of the sentence is the protection (#8573).
    it.each([', and', ', but', ', then', ';', ',', ' and'])(
        'reads a stay clause joined by "%s" as before',
        (joiner) => {
            for (const stay of [
                'everything else stays as it is',
                'everything else stays unchanged',
                'the other tracks stay as they are',
            ]) {
                const prompt = `turn the Vocals down 3 dB${joiner} ${stay}`;

                expect(readCore(prompt)).toEqual(NOTHING);
                expect(readCore(prompt, bassSelected)).toEqual(NOTHING);
            }
        }
    );

    it.each(['keep the faders of the rest unchanged', 'keep the fader of everything else unchanged'])(
        '"%s" protects only the gain operations of every other track',
        (protection) => {
            expect(readCore(`${CUT}${protection}`)).toEqual({
                ...NOTHING,
                protectedControls: REST_IDS.map((trackId) => ({ trackId, actionTypes: [...GAIN_ACTIONS] })),
            });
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

describe('a protection of the rest of the mix with an exception', () => {
    it.each([
        'leave everything but Vocals alone',
        'leave everything alone but Vocals',
        'everything except Vocals stays the same',
        'leave everything else but Vocals alone',
        'keep all but Vocals alone',
        'leave everything but "Vocals" alone',
        'everything besides Vocals stays unchanged',
        'leave every track but Vocals alone',
        'leave every other channel but Vocals alone',
        'keep all tracks except Vocals unchanged',
        'keep all the other channels except Vocals unchanged',
        'keep the other tracks except Vocals unchanged',
        'keep the rest of the mix except Vocals unchanged',
        'keep the rest of the tracks except Vocals unchanged',
        'leave everything in the mix but Vocals alone',
        'keep everything, except Vocals, unchanged',
        'leave everything (but Vocals) alone',
        // Cut at "but", "Vocals unchanged" would otherwise protect the track the clause leaves out.
        'keep everything but Vocals unchanged',
        'leave everything but Vocals locked',
        'keep the rest as-is',
    ])('protects every track but the request\'s target in "%s"', (protection) => {
        expect(readCore(`${CUT}${protection}`)).toEqual({ ...NOTHING, protectedTrackIds: REST_IDS });
    });

    it('leaves the excepted Bass out of the rest beside the Vocals target', () => {
        expect(readCore(`${CUT}leave everything but Bass alone`)).toEqual({
            ...NOTHING,
            protectedTrackIds: [drums.id, master.id],
        });
    });

    it('leaves out both the Drums target and the excepted Vocals', () => {
        expect(readCore('turn the Drums down 3 dB and leave everything but Vocals alone')).toEqual({
            ...NOTHING,
            protectedTrackIds: [bass.id, master.id],
        });
    });

    it('leaves out a track a later carve-out excepts from "keep the rest as-is"', () => {
        expect(readCore(`${CUT}keep the rest as-is except Bass`)).toEqual({
            ...NOTHING,
            protectedTrackIds: [drums.id, master.id],
        });
    });

    it('keeps the Bass protected beside an excepted clause', () => {
        expect(readCore(`${CUT}keep the Bass unchanged and leave everything but Vocals alone`)).toEqual({
            ...NOTHING,
            protectedTrackIds: [drums.id, master.id, bass.id],
        });
    });

    // An earlier "keep ..." clause is read as instructions, so the Bass it names stands as the named target.
    it('counts the kept Bass as the named target of the excepted clause after it', () => {
        expect(readCore('keep the Bass unchanged and leave everything but Vocals alone')).toEqual({
            ...NOTHING,
            protectedTrackIds: [drums.id, master.id, bass.id],
        });
    });

    // A role names no one track and an unknown name names none, so the clause reads as before.
    it.each([
        'leave everything except for the drum tracks, Bass and Vocals alone',
        'leave everything but the guitars alone',
        'leave everything but Cello alone',
    ])('reads nothing from "%s"', (protection) => {
        expect(readCore(`${CUT}${protection}`)).toEqual(NOTHING);
    });
});

// Text after a protection may hold an instruction the reader would never judge, so it must come last (#8573).
describe('a collective protection that is not the last thing in the request (#8573)', () => {
    const cut = 'turn the Vocals down 3 dB';

    it.each([
        `${cut}, keep everything else unchanged, pan the selected track 20% left`,
        `${cut}, leave everything else alone, pan the selected track 20% left`,
        `${cut}, keep them unchanged, pan the selected track 20% left`,
        `${cut}, keep everything else unchanged, mute the drum tracks`,
        `${cut} and don't touch anything else, pan Drums 20% left`,
        `${cut} and don't touch anything else. Pan Drums 20% left`,
        `Don't touch anything else, pan Drums 20% left and ${cut}`,
        `${cut} without changing anything else and pan Drums 20% left`,
        `${cut}, no changes to anything else, pan Drums 20% left`,
        `keep everything else unchanged and ${cut}`,
        `leave everything but Vocals alone and ${cut}`,
        `keep them unchanged and ${cut}`,
        `${cut}, keep everything else unchanged for now`,
        `${cut}, keep the other stuff unchanged, pan Drums 20% left`,
        `${cut}, keep everything else unchanged except the fader of Bass`,
        `${cut}, keep everything else unchanged "pan Drums left"`,
    ])('reads nothing collective from "%s"', (prompt) => {
        expect(readCore(prompt, bassSelected)).toEqual(NOTHING);
    });

    it('reads only the Bass clause that follows the kept rest', () => {
        const prompt = `${cut}, keep everything else unchanged and keep Bass unchanged`;

        expect(readCore(prompt, bassSelected)).toEqual({ ...NOTHING, protectedTrackIds: [bass.id] });
    });

    it.each([
        'keep everything else unchanged, please',
        'keep everything else unchanged. Thanks!',
        "don't touch anything else, thank you.",
        'without changing anything else',
    ])('protects the rest of the mix in "%s"', (protection) => {
        expect(readCore(`${cut} and ${protection}`)).toEqual({ ...NOTHING, protectedTrackIds: REST_IDS });
    });

    it('leaves the excepted Bass and Drums out of the rest', () => {
        expect(readCore(`${cut}, keep everything else unchanged, except for Bass and Drums`)).toEqual({
            ...NOTHING,
            protectedTrackIds: [master.id],
        });
    });
});

describe('an instruction outside the protection that does not name its own target (#8573)', () => {
    it.each([
        'turn the Vocals down 3 dB and mute the first track',
        'turn the Vocals down 3 dB and mute track 1',
        'turn the Vocals down 3 dB and mute the MIDI track',
        'turn the Vocals down 3 dB and pan the audio tracks left',
        'turn the Vocals down 3 dB and bypass all the compressors',
        'turn the Vocals down 3 dB and delete every MIDI clip',
        'turn the Vocals down 3 dB and make it warmer',
        'add an EQ to Vocals and every audio track',
        'add an EQ to Vocals with each audio track',
        'turn Vocals up 2 dB and the others down 2 dB',
        'turn the others down 2 dB under Vocals',
        'turn Vocals down 3 dB! Bypass the compressors',
    ])('reads nothing collective from "%s"', (instruction) => {
        expect(readCore(`${instruction}, keep everything else unchanged`)).toEqual(NOTHING);
        expect(readCore(`${instruction}, keep them unchanged`)).toEqual(NOTHING);
    });

    it.each([
        'turn the Vocals track down 3 dB',
        'turn the track "Vocals" down 3 dB',
        'please, turn "Vocals" down 3 dB',
    ])('protects the rest of the mix beside "%s"', (instruction) => {
        expect(readCore(`${instruction} and keep everything else unchanged`)).toEqual({
            ...NOTHING,
            protectedTrackIds: REST_IDS,
        });
    });

    it('protects the rest of the mix when each instruction names its track', () => {
        expect(readCore('mute Drums, turn Vocals down 3 dB, and keep everything else unchanged')).toEqual({
            ...NOTHING,
            protectedTrackIds: [bass.id, master.id],
        });
        expect(readCore('turn Vocals and Bass down 3 dB, keep everything else unchanged')).toEqual({
            ...NOTHING,
            protectedTrackIds: [drums.id, master.id],
        });
    });
});

describe('a protection opening with words beside a second named target (#8573)', () => {
    const snare = createTrack('track-snare', 'Snare');
    const mix = { ...context, tracks: [drums, bass, vocals, snare, master] };
    const cuts = 'turn the Vocals down 3 dB and the Bass down 3 dB';
    const protectedIds = (prompt: string) => readCore(prompt, mix).protectedTrackIds.toSorted();

    it.each([
        `${cuts}, keep everything else unchanged`,
        `${cuts}, Drums stay unchanged, keep everything else unchanged`,
    ])('leaves the Bass out of the rest in "%s"', (prompt) => {
        expect(protectedIds(prompt)).toEqual([drums.id, snare.id, master.id].toSorted());
    });

    // The piece "except Vocals ..." protects the Vocals on its own, as on main.
    it('leaves the Bass unprotected when the excepted list names it', () => {
        const prompt = `${cuts}, everything except Vocals and Bass stays the same`;

        expect(protectedIds(prompt)).toEqual([drums.id, vocals.id, snare.id, master.id].toSorted());
    });

    it('keeps the Bass protected when its own stay clause stands beside a kept rest', () => {
        const prompt = 'turn the Vocals down 3 dB, Bass stays unchanged, keep everything else unchanged';

        expect(protectedIds(prompt)).toEqual([drums.id, bass.id, snare.id, master.id].toSorted());
    });
});

describe('a protection of the other buses', () => {
    const reverb = createTrack('bus-reverb', 'Reverb', 'bus');
    const withBus = { ...context, tracks: [drums, bass, vocals, reverb, master] };

    it('protects the buses the request does not edit', () => {
        expect(readCore(`${CUT}keep the other buses unchanged`, withBus)).toEqual({
            ...NOTHING,
            protectedTrackIds: [reverb.id],
        });
    });
});

// A protection naming its objects collectively is never dropped: it protects what the closed lists read,
// or it refuses (#8573).
describe('a collective protection the closed forms do not read', () => {
    it.each([
        'keep everything else in the mix unchanged',
        'keep everything else exactly as it is',
        'keep everything else completely unchanged',
    ])('reads "%s" as the rest of the mix', (protection) => {
        expect(readCore(`${CUT}${protection}`)).toEqual({ ...NOTHING, protectedTrackIds: REST_IDS });
    });

    it.each([
        ['leave it all else alone', 'it all else'],
        ['keep them both unchanged', 'them both'],
        ["keep everyone else's levels as they are", 'everyone else levels'],
        ['keep the other buses unchanged', 'the other buses'],
        ['keep the other stuff unchanged', 'the other stuff'],
        ['keep the other faders unchanged', 'the other faders'],
    ])('reports "%s" unresolved', (protection, phrase) => {
        expect(readCore(`${CUT}${protection}`)).toEqual({ ...NOTHING, unresolved: [phrase] });
    });

    // Plain wordings for the other tracks that main runs: no closed form reads them and none refuses them (#8573).
    it.each([
        'keep the other instruments unchanged',
        'leave the other instruments alone',
        'keep all of the other tracks unchanged',
        'keep all of the other tracks exactly as they are',
        'keep all others unchanged',
        'keep any others unchanged',
        'keep all of the others unchanged',
        'keep the remaining channels unchanged',
        'keep the remaining unchanged',
        'keep the remainder unchanged',
        "keep the others' faders unchanged",
        'keep the rest of them unchanged',
        'keep the rest of the Bass track unchanged',
    ])('reads nothing from the plain wording "%s", as before', (protection) => {
        expect(readCore(`${CUT}${protection}`)).toEqual(NOTHING);
        expect(readCore(`${CUT}${protection}`, bassSelected)).toEqual(NOTHING);
    });

    // Ordinary requests with a collective word and no closed protection read exactly as they do on main (#8573).
    it.each([
        'make sure nothing clips',
        'lower both guitars 2 dB',
        'pan them left',
        'boost the rest of the chorus',
        'turn everything up 1 dB',
        'mute the other guitar',
        "don't touch anything on Drums",
        'turn the rest down 2 dB',
        'leave nothing out',
        'keep both takes',
        'keep them coming',
        'keep everything moving',
        'make the others quieter',
        'keep the vocals up front and lower everything else 2 dB',
    ])('reads nothing from the instruction "%s", as before', (prompt) => {
        expect(readCore(prompt)).toEqual(NOTHING);
        expect(readCore(prompt, bassSelected)).toEqual(NOTHING);
    });

    it.each([
        'keep them punchy',
        'keep everything balanced',
        'keep any reverb unchanged',
        'keep all the drums unchanged',
        'keep all other clips unchanged',
        'keep the other Drums clips unchanged',
        'keep both Drums clips unchanged',
        'keep the other effects unchanged',
        'keep both sends unchanged',
        'keep the other reverbs unchanged',
        'keep the rest of the chorus unchanged',
        'keep the other compressors unchanged',
        "keep the other sends' levels unchanged",
        'keep the other clip gains unchanged',
        'keep the other automation lanes unchanged',
        'keep both EQs unchanged',
        'keep the other plugin settings unchanged',
        "keep the Vocals' other settings unchanged",
        'keep everything else about the Vocals unchanged',
        'keep both choruses unchanged',
        'keep those frequencies intact',
    ])('reads nothing from "%s"', (protection) => {
        expect(readCore(`${CUT}${protection}`)).toEqual(NOTHING);
    });

    it.each([
        'any other track',
        'any other tracks',
        'any other channel',
        'any other channels',
        'any of the other tracks',
        'any of the other channels',
        'all instruments',
        'all the instruments',
        'every instrument',
        'each instrument',
        'the whole mix',
        'the entire mix',
        'all of the mix',
    ])('"keep %s unchanged" protects every track but the request\'s target', (member) => {
        expect(readCore(`${CUT}keep ${member} unchanged`)).toEqual({ ...NOTHING, protectedTrackIds: REST_IDS });
    });

    it('protects every other track from "don\'t touch any other tracks"', () => {
        expect(readCore(`${CUT}don't touch any other tracks`)).toEqual({ ...NOTHING, protectedTrackIds: REST_IDS });
    });

    it.each(['each', 'each one', 'every one', 'all three'])('reports "keep %s unchanged" unresolved', (member) => {
        expect(readCore(`${CUT}keep ${member} unchanged`)).toEqual({ ...NOTHING, unresolved: [member] });
    });

    // "make the vocals the same" is its own closed clause, as on main; the excepted form must not swallow it.
    it('reads only the Vocals clause in "leave everything but make the vocals the same"', () => {
        expect(readCore(`${CUT}leave everything but make the vocals the same`)).toEqual({
            ...NOTHING,
            protectedTrackIds: [vocals.id],
        });
    });

    it('keeps a refinement reading of the rest of the mix inert', () => {
        const read = readExplicitProtections(`${CUT}keep everything else exactly as it is`, context, {
            readsRestOfMix: false,
        });

        expect(read.unresolved).toEqual([]);
        expect(read.protectedTrackIds).toEqual([]);
    });
});
