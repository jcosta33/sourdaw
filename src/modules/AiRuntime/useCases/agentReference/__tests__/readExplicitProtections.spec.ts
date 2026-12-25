import { describe, expect, it } from 'vitest';

import { getCanonicalTrackRole } from '#/modules/Project/useCases';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { inertProtectionClauses, readExplicitProtections } from '../readExplicitProtections';

function createTrack(id: string, name: string, overrides: Partial<ProjectContextTrack> = {}): ProjectContextTrack {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        ...overrides,
    };
}

const keys = createTrack('track-keys', 'Keys');
const bass = createTrack('track-bass', 'Bass');
const drums = createTrack('track-drums', 'Drums');
const vocals = createTrack('track-vocals', 'Vocals');
const rockAndRoll = createTrack('track-rock', 'Rock and Roll');
const drumBus = createTrack('track-drum-bus', 'Drum Bus');
const subBoost = createTrack('track-sub-boost', 'Sub Boost');
const homeAlone = createTrack('track-home-alone', 'Home Alone');
const drBeat = createTrack('track-dr-beat', 'Dr. Beat');
const guitar = createTrack('track-guitar', 'Guitar', {
    clips: [
        {
            id: 'clip-lead',
            name: 'Lead',
            type: 'audio',
            startBeat: 0,
            endBeat: 8,
            noteCount: 0,
            locked: false,
        },
    ],
    devices: [{ id: 'device-comp', type: 'compressor', name: 'Glue', bypassed: false, parameters: [] }],
});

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
    tracks: [
        { ...keys, vcaGroupId: 'vca-strings' },
        { ...bass, vcaGroupId: 'vca-strings' },
        drums,
        vocals,
        rockAndRoll,
        drumBus,
        subBoost,
        homeAlone,
        drBeat,
        guitar,
        createTrack('vca-strings', 'Strings', { kind: 'vca' }),
    ],
    markers: [{ id: 'marker-chorus', name: 'Chorus', beat: 32 }],
    sections: [{ id: 'section-verse', name: 'Verse', startBeat: 0, endBeat: 32 }],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};
const drumsSelected: ProjectContext = { ...context, selectedTrackId: drums.id };
const keysSelected: ProjectContext = { ...context, selectedTrackId: keys.id };
const noVcaProject: ProjectContext = {
    ...context,
    tracks: [keys, bass, drums, vocals, rockAndRoll, drumBus, subBoost, homeAlone, drBeat, guitar],
};
function unresolvedIn(prompt: string, project: ProjectContext = context): string[] {
    return readExplicitProtections(prompt, project).unresolved;
}

const SEND_ACTIONS = ['addSend', 'removeSend', 'setSend'];
const NOTHING = {
    resolvedTrackClauses: expect.any(Array),
    unresolved: [],
    unreadHeldClauses: [],
    protectedTrackIds: [],
    namedTrackIds: [],
    protectedControls: [],
    protectedNameRanges: [],
};

describe('readExplicitProtections', () => {
    describe('strict track-owner clause consumption', () => {
        it.each(['leave Keys unchanged', 'leave the fader of Keys alone', 'make Vocals warmer except Keys'])(
            'withholds an ambiguous named owner span without dropping facts in %s',
            (prompt) => {
                const otherKeys = createTrack('track-other-keys', 'Keys');
                const project = { ...context, tracks: [...context.tracks, otherKeys] };
                const original = readExplicitProtections(prompt, project);
                const strict = readExplicitProtections(prompt, project, { requireUniqueTrackOwners: true });

                expect(original.resolvedTrackClauses).toHaveLength(1);
                expect(
                    new Set([
                        ...original.protectedTrackIds,
                        ...original.protectedControls.map((control) => control.trackId),
                    ])
                ).toEqual(new Set([keys.id, otherKeys.id]));
                expect(strict).toEqual({ ...original, resolvedTrackClauses: [] });
            }
        );

        it('consumes individually unique list members while retaining both owners', () => {
            const prompt = 'leave Keys and Bass unchanged';
            const original = readExplicitProtections(prompt, context);
            const strict = readExplicitProtections(prompt, context, { requireUniqueTrackOwners: true });

            expect(original.protectedTrackIds).toEqual([keys.id, bass.id]);
            expect(original.resolvedTrackClauses).toEqual([{ start: 0, end: prompt.length }]);
            expect(strict).toEqual(original);
        });

        it('keeps reserved selection precedence and quoted literal owners', () => {
            const collision = createTrack('track-selected-name', 'Selected Track');
            const project = { ...context, tracks: [...context.tracks, collision] };
            const selection = "leave the selected track's fader alone";
            const quoted = 'leave the fader of "Selected Track" alone';
            const selected = { ...project, selectedTrackId: drums.id };
            const absent = readExplicitProtections(selection, project, { requireUniqueTrackOwners: true });
            const bound = readExplicitProtections(selection, selected, { requireUniqueTrackOwners: true });
            const literal = readExplicitProtections(quoted, project, { requireUniqueTrackOwners: true });

            expect(absent).toEqual(readExplicitProtections(selection, project));
            expect(absent.unresolved).toEqual(["the selected track's fader"]);
            expect(absent.resolvedTrackClauses).toEqual([]);
            expect(bound).toEqual(readExplicitProtections(selection, selected));
            expect(bound.protectedControls).toEqual([{ trackId: drums.id, actionTypes: ['setTrackGain'] }]);
            expect(bound.resolvedTrackClauses).toEqual([{ start: 0, end: selection.length }]);
            expect(literal).toEqual(readExplicitProtections(quoted, project));
            expect(literal.protectedControls).toEqual([{ trackId: collision.id, actionTypes: ['setTrackGain'] }]);
            expect(literal.resolvedTrackClauses).toEqual([{ start: 0, end: quoted.length }]);
        });

        it.each(['device', 'clip'] as const)(
            'leaves mixed track-and-%s names unread without dropping facts',
            (kind) => {
                const mixed = createTrack('track-mixed', 'Bass');
                if (kind === 'device') {
                    mixed.devices = [{ id: 'device-bass', name: 'Bass', type: 'builtin-eq', bypassed: false }];
                    mixed.deviceCount = 1;
                } else {
                    mixed.clips = [
                        { id: 'clip-bass', name: 'Bass', type: 'audio', startBeat: 0, endBeat: 8, noteCount: 0 },
                    ];
                    mixed.clipCount = 1;
                }
                const project = { ...context, tracks: [mixed] };
                const prompt = 'leave Bass unchanged';
                const strict = readExplicitProtections(prompt, project, { requireUniqueTrackOwners: true });

                expect(strict).toEqual(readExplicitProtections(prompt, project));
                expect(strict.protectedTrackIds).toEqual([mixed.id]);
                expect(strict.resolvedTrackClauses).toEqual([]);
            }
        );

        it('retains original UTF16 source spans after astral text', () => {
            const emojiVocals = createTrack('track-emoji-vocals', '🥁 Vocals');
            const protection = 'leave the fader of Keys alone';
            const prompt = `make "🥁 Vocals" warmer; ${protection}`;
            const project = { ...context, tracks: [emojiVocals, keys] };
            const strict = readExplicitProtections(prompt, project, { requireUniqueTrackOwners: true });

            expect(strict).toEqual(readExplicitProtections(prompt, project));
            expect(strict.protectedControls).toEqual([{ trackId: keys.id, actionTypes: ['setTrackGain'] }]);
            expect(strict.resolvedTrackClauses).toEqual([
                { start: prompt.indexOf(protection), end: prompt.indexOf(protection) + protection.length },
            ]);
        });
    });

    describe('refuses only an object form that names a project object and binds to none', () => {
        it.each([
            // a control of it
            ['do not change pan, solo, and fader of Ghost', ['Ghost']],
            ["don't change the pan of Ghost", ['Ghost']],
            ['turn Keys down 3 dB; the pan of Ghost stays as is', ['Ghost']],
            ['leave the volume or the fader of the Kick alone', ['Kick']],
            ['keep the fader of Ghost as is', ['Ghost']],
            ['leave the pan on Kick alone', ['Kick']],
            // a possessive control
            ["leave Ghost's fader alone", ['Ghost']],
            ["leave Mike's fader alone", ['Mike']],
            ['leave the Kick fader alone', ['Kick']],
            ['keep the Kick pan as is', ['Kick']],
            ['leave the Kick VCA alone', ['Kick']],
            ['leave the Ghost audio track alone', ['Ghost audio']],
            ['leave Ghost’s fader alone', ['Ghost']],
            ["don't touch Ghost's pan", ['Ghost']],
            // a singular kind of it
            ['leave the Ghost track alone', ['Ghost']],
            ['keep the Ghost track as is', ['Ghost']],
            ['keep the "Ghost" track as is', ['Ghost']],
            ['leave the "Ghost" bus alone', ['Ghost']],
            ['turn Keys down 3 dB; the Ghost send stays as is', ['Ghost']],
            ['leave the Backing Vocal track alone', ['Backing Vocal']],
            ['turn Keys down 3 dB; Leave the Ghost track alone', ['Ghost']],
            // a position
            ['leave the first track alone', ['first track']],
            ['leave Keys as well as the first track alone', ['first track']],
            ['leave Keys along with the second track alone', ['second track']],
            ['leave the 2nd track alone', ['2nd track']],
            ['leave Keys as well as the last one alone', ['last one']],
            ['leave the Keys alone except the second one', ['second one']],
            ['leave the next one alone', ['next one']],
            ["don't touch track 2", ['track 2']],
            // a selection phrase
            ['leave Keys plus it alone', ['it']],
            ['leave this track alone', ['this track']],
            ['leave the selected track alone', ['the selected track']],
            ["don't touch it", ['it']],
            ['keep its pan as is', ['its pan']],
            ["leave the selected track's fader alone", ["the selected track's fader"]],
        ])('reports the reference in "%s"', (prompt, expected) => {
            expect(unresolvedIn(prompt)).toEqual(expected);
        });

        it('reports a selection phrase when only a clip is selected and the phrase names a track', () => {
            const clipSelected = { ...context, selectedClipId: 'clip-lead', selectedClipIds: ['clip-lead'] };

            expect(unresolvedIn('leave this track alone', clipSelected)).toEqual(['this track']);
            expect(unresolvedIn('leave this one alone', clipSelected)).toEqual([]);
        });

        it('reports a pronoun beside two named targets, which could be either', () => {
            expect(unresolvedIn('turn Keys and Bass down 3 dB, then keep its pan as is')).toEqual(['its pan']);
        });

        it('reports a position when the project has no tracks', () => {
            expect(unresolvedIn('leave the first track alone', { ...context, tracks: [] })).toEqual(['first track']);
        });

        it('refuses the #5339 reproduction when Strings is absent', () => {
            expect(
                unresolvedIn('turn the Drums down 3 dB; do not change pan, solo, and fader of Strings', noVcaProject)
            ).toEqual(['Strings']);
        });
    });

    describe('grounds everything else as main does', () => {
        it.each([
            // a bare name, whatever it may be, and any capitalization
            'leave the Kick alone',
            'Ghost stays as is',
            'leave Keys and Ghost alone',
            'with Ghost unchanged',
            'no changes to Ghost',
            'without touching Ghost',
            'leave Ghost be',
            'leave Keys alone except Ghost',
            'leave the Vocal alone',
            'leave the Drum alone',
            'leave the Drum Buss alone',
            'keep the Attack as is',
            "don't touch the Tuning",
            'Swing stays the same',
            'Inputs unchanged',
            'Leave The Keys Alone',
            'Keep Everything Else The Same',
            'keep Spotify loudness in mind',
            'and keep Mike happy',
            'keep the Abbey Road vibe intact',
            'keep the Low End as is',
            'leave the Equalizer alone',
            // plural categories and kinds of track
            'leave the Audio tracks alone',
            'leave the Backing tracks alone',
            'leave the audio track alone',
            // a control of a description, not of a name
            'keep the level of the mix the same',
            "don't change the volume of the song",
            'keep the gain of each track the same',
            'keep the level of detail as is',
            "keep the song's level as is",
            "keep everyone's levels the same",
            "keep the singer's pan as is",
            'keep the fader of everything else as is',
            // conventional terms are the project's own routing
            'leave the Mix bus alone',
            'keep the Stereo bus as is',
            'leave the FX return alone',
            'leave the Click track alone',
            'leave the Master track alone',
            "don't touch the drum group",
            'leave the vocal bus alone',
            "don't change the master bus",
            'leave the master channel alone',
            'leave the MIDI track alone',
            // quoted text and qualities
            'keep "Ghost" as is',
            'keep the "warm" sound as is',
            "don't change the 'vibe'",
            'keep the drum pattern as is',
            'leave the drum fills alone',
            'keep the vocal chain intact',
            'keep it warm',
            'keep the groove intact',
            "don't change the feel",
            'keep the mix balanced',
            // the rest of the mix and project settings
            'keep everything else unchanged',
            'leave the rest of the song alone',
            "don't touch the others",
            'do not change the tempo',
            'keep the BPM the same',
            'keep the time signature as is',
            'do not change the Time Signature',
            'keep the Meter as is',
            // filler, possessives, kind nouns beside a bound name
            'leave my Keys alone',
            'keep the Keys at the same level',
            "keep Bass's pan unchanged",
            "leave the Keys' fader alone",
            'leave the Keys and its sends alone',
            'please leave Keys alone',
            'leave the Drum Bus return alone',
            'leave the Keys track and the Bass bus alone',
            "don't change the Glue compressor",
            // notes, markers, sections, the selected clip
            "don't edit the Keys MIDI",
            'keep the selected clip as is',
            "don't move the Chorus marker",
            'leave the Chorus marker alone',
            'leave the Verse alone',
            // controls alone and non-protective senses
            'leave the Levels alone',
            'leave pan alone',
            'keep going',
            'leave it at that',
            'keep it simple',
            'leave room for the Keys',
            'rename Keys to "leave Ghost alone"',
            'rename Guitar to Keep Them Separate',
            "don't change the Keys until Friday",
            "don't touch the Keys, Sam is still editing them",
            'Sarah likes the Keys as is',
            // names with stop words and punctuation read whole
            'leave "Rock and Roll" alone',
            'leave Rock and Roll alone',
            'leave Sub Boost alone',
            'keep Home Alone unchanged',
            "don't touch Dr. Beat",
            'leave "Dr. Beat" alone',
            'leave Keys, Rock and Roll as well as Dr. Beat alone',
        ])('finds nothing unresolved in "%s"', (prompt) => {
            expect(unresolvedIn(`turn Keys down 3 dB; ${prompt}`)).toEqual([]);
            expect(unresolvedIn(prompt)).toEqual([]);
            expect(unresolvedIn(`turn Keys down 3 dB. ${prompt}.`)).toEqual([]);
        });

        it('reads a capitalized protection verb inside a clause as a title, and after a semicolon or colon as a request', () => {
            expect(unresolvedIn('turn Keys down 3 dB and Keep Them Separate')).toEqual([]);
            expect(unresolvedIn('turn Keys down 3 dB; Leave the Ghost track alone')).toEqual(['Ghost']);
            expect(unresolvedIn('turn Keys down 3 dB: Keep the Ghost track unchanged')).toEqual(['Ghost']);
            expect(unresolvedIn('turn Keys down 3 dB; Leave The Keys Alone')).toEqual([]);
        });
    });

    describe('a track named by its exact name', () => {
        it.each([
            ['leave Keys alone'],
            ['keep Keys as is'],
            ['do not change Keys'],
            ['turn Drums down 3 dB; Keys stays as is'],
            ['turn Drums down 3 dB and Keys stays as is'],
            ['with Keys unchanged'],
            ['leave the Keys track alone'],
            ['Leave The Keys Alone'],
        ])('protects it as a whole in "%s"', (protection) => {
            const prompt = protection.startsWith('turn') ? protection : `turn Drums down 3 dB; ${protection}`;

            expect(readExplicitProtections(prompt, context)).toEqual({
                ...NOTHING,
                protectedTrackIds: [keys.id],
                namedTrackIds: [keys.id],
                protectedNameRanges: [{ start: prompt.indexOf('Keys'), end: prompt.indexOf('Keys') + 'Keys'.length }],
            });
        });

        it('protects only the controls a protection names beside it', () => {
            expect(readExplicitProtections('turn Drums down 3 dB; leave the Keys fader alone', context)).toEqual({
                ...NOTHING,
                protectedControls: [{ trackId: keys.id, actionTypes: ['setTrackGain'] }],
            });
            expect(readExplicitProtections("turn Drums down 3 dB; keep Bass's pan unchanged", context)).toEqual({
                ...NOTHING,
                protectedControls: [{ trackId: bass.id, actionTypes: ['setTrackPan'] }],
            });
        });

        it.each([
            'turn Drums down 3 dB and keep Keys happy',
            'turn Drums down 3 dB and leave room for the Keys',
            'turn Drums down 3 dB and keep the Keys the same as the Bass',
            'turn Drums down 3 dB; keep the Bass Mono as is',
            'turn Drums down 3 dB; leave the Guitar compressor alone',
            'turn Drums down 3 dB; leave the Glue alone',
            'turn Drums down 3 dB except the Keys into the Bass',
        ])('protects nothing it only mentions in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual([]);
        });

        it('names a track an exclusion carves out of an instruction', () => {
            expect(readExplicitProtections('turn Drums down 3 dB except Bass', context)).toMatchObject({
                protectedTrackIds: [bass.id],
            });
        });

        it.each(['turn Drums down 3 dB, not Keys', 'turn Drums down 3 dB and not Keys'])(
            'names a track a coordinated bare not carves out of an instruction in "%s"',
            (prompt) => {
                expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual([keys.id]);
            }
        );

        it.each([
            'Keep Keys, not Bass, unchanged',
            'keep Keys, not Bass, as is',
            'turn Drums down 3 dB and keep Keys, not Bass, unchanged',
        ])('keeps a keep clause whole across a coordinated not before its closing word in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual([keys.id]);
        });

        it.each([
            'turn Drums down 3 dB, the problem is not Keys',
            'turn Drums down 3 dB; what clashes is not the Keys',
        ])('reads no carve-out from a not inside a clause in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual([]);
        });

        it.each([
            'turn Drums down 3 dB and leave Bass alone, do not change Keys',
            "turn Drums down 3 dB and leave Bass alone, don't touch Keys",
        ])('reads a do not instruction as its own prohibition, not a carve-out, in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual([bass.id, keys.id]);
        });

        it.each([
            'lower everything by 3 dB, skip Keys',
            'lower everything by 3 dB, skipping Keys',
            'lower everything by 3 dB, ignore Keys',
            'lower everything by 3 dB, ignoring Keys',
        ])('protects the track a skip verb sets aside in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual([keys.id]);
        });

        it.each([
            ['Lower everything by 3 dB, skip Keys', [keys.id]],
            ["Lower everything by 3 dB, and don't skip Keys", []],
            ['Lower everything by 3 dB, and don’t skip Keys', []],
            ['Lower everything by 3 dB, and dont skip Keys', []],
            ['Lower everything by 3 dB, and do not skip Keys', []],
            ['Lower everything by 3 dB, and do not ever skip Keys', []],
            ['Lower everything by 3 dB, and never skip Keys', []],
            ['Lower everything by 3 dB, and cannot skip Keys', []],
            ["Lower everything by 3 dB, and won't skip Keys", []],
            ['Lower everything by 3 dB, and wont skip Keys', []],
            ["Lower everything by 3 dB, and shouldn't skip Keys", []],
            ['Lower everything by 3 dB, and shouldnt skip Keys', []],
            ['Lower everything by 3 dB, and just skip Keys', [keys.id]],
            ['Lower everything by 3 dB, skipping Keys', [keys.id]],
            ['Lower everything by 3 dB. Not skipping Keys.', []],
            ['Lower everything by 3 dB without skipping Keys', []],
            ['Lower everything by 3 dB, no skipping Keys', []],
            ['Lower everything by 3 dB, ignore the Bass', [bass.id]],
            ["Lower everything by 3 dB, and can't ignore the Bass", []],
            ['Lower everything by 3 dB, and cant ignore the Bass', []],
            ["Lower everything by 3 dB, and don't even ignore the Bass", []],
            ['Lower everything by 3 dB, and do not just ignore the Bass', []],
            ['Lower everything by 3 dB, ignoring the Bass', [bass.id]],
            ['Lower everything by 3 dB without ignoring the Bass', []],
            ["Lower everything by 3 dB, don't touch Drums, skip Keys", [drums.id, keys.id]],
        ])('reads a skip verb a negation governs as an inclusion in "%s"', (prompt, protectedTrackIds) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual(protectedTrackIds);
        });

        it.each([
            ['Do not change Keys, not Bass or Drums.', [keys.id, drums.id]],
            ['Do not change Keys, not Bass, Drums.', [keys.id, drums.id]],
            ['Do not change Keys and not Bass.', [keys.id]],
        ])('keeps a prohibition whole across a coordinated not in "%s"', (prompt, protectedTrackIds) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual(protectedTrackIds);
        });
    });

    describe('reserved and complete owners', () => {
        it.each(['Render', 'Export'])(
            'retains a missing instruction-word owner %s inside a closed object form',
            (owner) => {
                const prompt = `turn the Drums down 3 dB; leave the ${owner} bus alone`;

                expect(readExplicitProtections(prompt, context)).toMatchObject({
                    unresolved: [owner],
                    protectedTrackIds: [],
                    resolvedTrackClauses: [],
                });
            }
        );

        it('keeps a known instruction-word owner as one complete UTF16 protection span', () => {
            const emojiDrums = createTrack('track-emoji-drums', '🥁 Drums');
            const render = createTrack('track-render', 'Render', { kind: 'bus' });
            const protection = 'leave the Render bus alone';
            const prompt = `turn "🥁 Drums" down 3 dB; ${protection}; turn Keys down 2 dB`;
            const reading = readExplicitProtections(prompt, {
                ...context,
                tracks: [...context.tracks, emojiDrums, render],
            });

            expect(reading.unresolved).toEqual([]);
            expect(reading.protectedTrackIds).toEqual([render.id]);
            expect(reading.resolvedTrackClauses).toEqual([
                { start: prompt.indexOf(protection), end: prompt.indexOf(protection) + protection.length },
            ]);
        });

        it('retains a missing instruction-word owner after bounded and', () => {
            const prompt = 'turn Drums down 3 dB; leave the Bass track and Render bus alone';

            expect(readExplicitProtections(prompt, context)).toMatchObject({
                unresolved: ['Render'],
                protectedTrackIds: [bass.id],
                resolvedTrackClauses: [],
            });
        });

        it.each(['and turn', 'then turn', ', turn'])(
            'ends a closed protection before a genuine following instruction introduced by %s',
            (connector) => {
                const protection = 'leave the Bass track alone';
                const prompt = `${protection} ${connector} the Keys down 2 dB`;
                const reading = readExplicitProtections(prompt, context);

                expect(reading.unresolved).toEqual([]);
                expect(reading.protectedTrackIds).toEqual([bass.id]);
                expect(reading.protectedTrackIds).not.toContain(keys.id);
            }
        );

        it('retains a whole-track candidate without consuming a mixed track-and-device name', () => {
            const sameNameBass = createTrack('track-device-name-bass', 'Bass', {
                devices: [{ id: 'device-same-name-bass', name: 'Bass', type: 'builtin-eq', bypassed: false }],
                deviceCount: 1,
            });
            const reading = readExplicitProtections('leave Bass unchanged', {
                ...context,
                tracks: [sameNameBass],
            });

            expect(reading.protectedTrackIds).toEqual([sameNameBass.id]);
            expect(reading.unresolved).toEqual([]);
            expect(reading.resolvedTrackClauses).toEqual([]);
        });

        it('retains a whole-track candidate without consuming a mixed track-and-clip name', () => {
            const sameNameBass = createTrack('track-same-name-bass', 'Bass', {
                clips: [
                    { id: 'clip-same-name-bass', name: 'Bass', type: 'audio', startBeat: 0, endBeat: 8, noteCount: 0 },
                ],
                clipCount: 1,
            });
            const reading = readExplicitProtections('leave Bass unchanged', {
                ...context,
                tracks: [sameNameBass],
            });

            expect(reading.protectedTrackIds).toEqual([sameNameBass.id]);
            expect(reading.unresolved).toEqual([]);
            expect(reading.resolvedTrackClauses).toEqual([]);
        });

        const piano = createTrack('track-piano', 'Piano');
        it.each([
            ['leave Ghost then Keys alone', keys.id, context],
            ['Piano and Ghost stay as they are', piano.id, { ...context, tracks: [...context.tracks, piano] }],
        ])('keeps the known compound member in "%s"', (protection, trackId, project) => {
            expect(readExplicitProtections(`turn Drums down 3 dB; ${protection}`, project)).toMatchObject({
                unresolved: [],
                protectedTrackIds: [trackId],
                protectedControls: [],
                resolvedTrackClauses: [],
            });
        });

        it('keeps a closed then-list as one complete original UTF16 protection span', () => {
            const emojiDrums = createTrack('track-emoji-drums', '🥁 Drums');
            const protection = 'leave Bass then Keys alone';
            const prompt = `turn "🥁 Drums" down 3 dB; ${protection}`;
            const reading = readExplicitProtections(prompt, { ...context, tracks: [...context.tracks, emojiDrums] });

            expect(reading.protectedTrackIds).toEqual([bass.id, keys.id]);
            expect(reading.protectedControls).toEqual([]);
            expect(reading.resolvedTrackClauses.map(({ start, end }) => prompt.slice(start, end).trim())).toEqual([
                protection,
            ]);
        });

        it('retains an unresolved object-form member beside a known then-tail owner', () => {
            const reading = readExplicitProtections('leave the Ghost track then Keys alone', context);

            expect(reading.unresolved).toEqual(['Ghost']);
            expect(reading.protectedTrackIds).toEqual([keys.id]);
            expect(reading.resolvedTrackClauses).toEqual([]);
        });

        it.each([
            ['leave Bass then mute Keys alone', [bass.id], context],
            ['leave Bass then mute Strings alone', [bass.id], context],
            ['leave Bass then mute the selected track alone', [bass.id], drumsSelected],
            ['leave Bass then pan then Keys alone', [bass.id, keys.id], context],
            ['leave pan then Keys alone', [keys.id], context],
        ])('keeps an unread then member from adopting an owner in "%s"', (prompt, trackIds, project) => {
            const reading = readExplicitProtections(prompt, project);

            expect(reading.protectedTrackIds).toEqual(trackIds);
            expect(reading.protectedControls).toEqual([]);
            expect(reading.resolvedTrackClauses).toEqual([]);
        });

        it.each([
            ['leave Ghost then turn Keys down 2 dB', []],
            ['leave Keys alone then turn Bass down 2 dB', [keys.id]],
            ['leave Ghost; Keys alone', []],
            ['leave Ghost. Keys alone', []],
            ['Keys alone', []],
            ['keep Ghost then Keys punchy', []],
            ['leave Ghost then keep Keys unchanged', [keys.id]],
        ])('ends protection authority at the existing boundary in "%s"', (prompt, trackIds) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual(trackIds);
        });

        it.each(['leave "Now Then" alone', 'leave Now Then alone'])(
            'keeps a project name containing then whole in "%s"',
            (prompt) => {
                const named = createTrack('track-now-then', 'Now Then');
                const reading = readExplicitProtections(prompt, { ...context, tracks: [...context.tracks, named] });

                expect(reading.protectedTrackIds).toEqual([named.id]);
                expect(reading.resolvedTrackClauses.map(({ start, end }) => prompt.slice(start, end))).toEqual([
                    prompt,
                ]);
            }
        );

        it.each([
            'leave Bass then Keys and the Missing clip alone',
            'leave Bass then Keys alone with the Missing clip',
        ])('leaves unread compound clip residue unconsumed in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context).resolvedTrackClauses).toEqual([]);
        });

        it('reads unquoted selection before a project display name, while quotes stay literal', () => {
            const collision = createTrack('track-selected-name', 'Selected Track');
            const project = { ...context, tracks: [...context.tracks, collision] };
            const prompt = "turn Drums down 3 dB; leave the selected track's fader alone";

            expect(readExplicitProtections(prompt, project).unresolved).toEqual(["the selected track's fader"]);
            expect(readExplicitProtections(prompt, { ...project, selectedTrackId: drums.id })).toMatchObject({
                unresolved: [],
                protectedControls: [{ trackId: drums.id, actionTypes: ['setTrackGain'] }],
            });
            expect(readExplicitProtections('leave the fader of "Selected Track" alone', project)).toMatchObject({
                unresolved: [],
                protectedControls: [{ trackId: collision.id, actionTypes: ['setTrackGain'] }],
            });
        });

        it('proves an entire resolved track clause before separating it from clip completeness', () => {
            const whole = 'turn Drums down 3 dB; leave the fader of "Drum Bus" alone';
            const reading = readExplicitProtections(whole, context);
            expect(reading.resolvedTrackClauses.map(({ start, end }) => whole.slice(start, end))).toEqual([
                'leave the fader of "Drum Bus" alone',
            ]);
            for (const prompt of [
                `${whole} with the Missing clip`,
                'turn Drums down 3 dB; leave the fader of "Drum Bus" and the Missing clip alone',
            ]) {
                expect(readExplicitProtections(prompt, context).resolvedTrackClauses).toEqual([]);
            }
        });

        it('requires the whole quoted owner even when another project name is contained in it', () => {
            expect(readExplicitProtections('leave the fader of "Bass Amp" alone', context).unresolved).toEqual([
                'Bass Amp',
            ]);
            expect(readExplicitProtections('leave the fader of "Main Bass" alone', context).unresolved).toEqual([
                'Main Bass',
            ]);
            expect(readExplicitProtections('leave the fader of "Drum Bus" alone', context)).toMatchObject({
                unresolved: [],
                protectedControls: [{ trackId: drumBus.id, actionTypes: ['setTrackGain'] }],
            });
        });

        it.each(['overall level', 'Overall level', 'Overall Level', 'OVERALL LEVEL'])(
            'reads the conventional aggregate %s independently of capitalization and clause position',
            (quality) => {
                for (const prompt of [
                    `turn Drums down 3 dB; keep the ${quality} the same`,
                    `keep the ${quality} the same; turn Drums down 3 dB`,
                ]) {
                    expect(unresolvedIn(prompt)).toEqual([]);
                }
            }
        );

        it.each(['Kick pan', 'Kick Pan', 'KICK PAN', '"kick" pan', '"Overall" level', '"Master" level'])(
            'keeps explicit missing-owner evidence strict in %s',
            (owner) => {
                expect(unresolvedIn(`turn Drums down 3 dB; keep the ${owner} as is`)).not.toEqual([]);
                expect(unresolvedIn(`keep the ${owner} as is; turn Drums down 3 dB`)).not.toEqual([]);
            }
        );

        it.each([
            ['leave the fader of "Bass Amp" alone', ['Bass Amp']],
            ["leave the selected track's fader alone", ["the selected track's fader"]],
            ['keep its pan as is', []],
        ])('keeps original UTF16 offsets after an astral project name before %s', (protection, unresolved) => {
            const emojiDrums = createTrack('track-emoji-drums', '🥁 Drums');
            const prompt = `turn "🥁 Drums" down 3 dB; ${protection}`;

            expect(readExplicitProtections(prompt, { ...context, tracks: [emojiDrums] }).unresolved).toEqual(
                unresolved
            );
        });

        it('returns the original UTF16 source span of a resolved clause after astral text', () => {
            const emojiDrums = createTrack('track-emoji-drums', '🥁 Drums');
            const protection = 'leave the fader of "Bass" alone';
            const prompt = `turn "🥁 Drums" down 3 dB; ${protection}`;
            const reading = readExplicitProtections(prompt, { ...context, tracks: [emojiDrums, bass] });

            expect(reading.protectedControls).toEqual([{ trackId: bass.id, actionTypes: ['setTrackGain'] }]);
            expect(reading.resolvedTrackClauses.map(({ start, end }) => prompt.slice(start, end).trim())).toEqual([
                protection,
            ]);
        });

        it('does not protect the members of a VCA mentioned in an unclosed quality', () => {
            expect(readExplicitProtections('turn Keys down 3 dB and keep Strings punchy', context)).toEqual(NOTHING);
        });
    });

    describe('selection', () => {
        it('protects the whole selected track through a selection phrase', () => {
            expect(readExplicitProtections('leave this track alone', keysSelected)).toEqual({
                ...NOTHING,
                protectedTrackIds: [keys.id],
            });
            expect(readExplicitProtections('leave Drums along with this track alone', keysSelected)).toMatchObject({
                unresolved: [],
                protectedTrackIds: expect.arrayContaining([keys.id, drums.id]),
            });
        });

        it.each([
            ["leave the selected track's fader alone", ['setTrackGain']],
            ['leave the selected track’s fader alone', ['setTrackGain']],
            ["keep this track's volume as is", ['setTrackGain']],
            ['keep its pan as is', ['setTrackPan']],
            ['leave the selected track sends and fader alone', [...SEND_ACTIONS, 'setTrackGain']],
        ])('protects only the controls "%s" names on the selected track', (prompt, actionTypes) => {
            expect(readExplicitProtections(prompt, drumsSelected)).toEqual({
                ...NOTHING,
                protectedControls: [{ trackId: drums.id, actionTypes }],
            });
        });

        it.each([
            'keep the selected track settings as is',
            'keep this track routing as is',
            'turn Keys down 3 dB with the selected track unchanged',
            'turn Keys down 3 dB except the selected track',
        ])('protects the whole selected track in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, drumsSelected)).toMatchObject({
                unresolved: [],
                protectedTrackIds: [drums.id],
            });
        });

        it.each([
            "leave the selected track's fader alone",
            'keep the selected track settings as is',
            'turn Keys down 3 dB with the selected track unchanged',
            'turn Keys down 3 dB except the selected track',
        ])('reports "%s" unbound with nothing selected', (prompt) => {
            expect(unresolvedIn(prompt)).toHaveLength(1);
        });

        it('binds "it" and "its" to the request\'s one named target, protecting only the control named', () => {
            expect(readExplicitProtections('turn Keys down 3 dB but keep its pan as is', context)).toEqual({
                ...NOTHING,
                protectedControls: [{ trackId: keys.id, actionTypes: ['setTrackPan'] }],
            });
            expect(readExplicitProtections('turn Keys down 3 dB, then leave it alone', context)).toEqual(NOTHING);
        });

        it('uses the selection for "it" only when the request names no target', () => {
            expect(readExplicitProtections('turn Keys down 3 dB but keep its pan as is', drumsSelected)).toMatchObject({
                protectedControls: [{ trackId: keys.id, actionTypes: ['setTrackPan'] }],
            });
            expect(readExplicitProtections('keep its pan as is', drumsSelected)).toMatchObject({
                protectedControls: [{ trackId: drums.id, actionTypes: ['setTrackPan'] }],
            });
        });

        it('only exempts the selected track from a protection it is carved out of', () => {
            expect(
                readExplicitProtections('turn Keys down 3 dB and leave Bass alone except this track', keysSelected)
            ).toMatchObject({ unresolved: [], protectedTrackIds: [bass.id] });
            expect(unresolvedIn('turn Keys down 3 dB and leave Bass alone except this track')).toEqual(['this track']);
        });
    });

    describe('VCA groups', () => {
        it.each([
            'do not change pan, solo, and fader of Strings',
            'turn Drums down 3 dB except Strings',
            'turn Drums down 3 dB but not Strings',
            'turn Drums down 3 dB, excluding Strings',
        ])('protects the VCA track and member tracks of a VCA group in "%s"', (prompt) => {
            const reading = readExplicitProtections(prompt, context);

            expect(reading.unresolved).toEqual([]);
            expect(reading.protectedTrackIds).toEqual(['vca-strings', keys.id, bass.id]);
        });

        it('does not protect a VCA group an exception carves out of a protection', () => {
            expect(readExplicitProtections('leave everything alone except Strings', context)).toEqual(NOTHING);
            expect(
                readExplicitProtections('turn Drums down 3 dB and leave Bass alone except Strings', context)
            ).toMatchObject({ unresolved: [], protectedTrackIds: [bass.id] });
        });
    });

    describe('intact exempts only a quality', () => {
        it.each([
            ['keep Strings intact', ['vca-strings', keys.id, bass.id], context],
            ['Strings stays intact', ['vca-strings', keys.id, bass.id], context],
            ['keep the selected track intact', [drums.id], drumsSelected],
            ['keep this track intact', [drums.id], drumsSelected],
            ['keep Keys intact', [keys.id], context],
        ])('still protects what "%s" binds', (protection, trackIds, project) => {
            const reading = readExplicitProtections(`turn Bass down 3 dB; ${protection}`, project);

            expect(reading.unresolved).toEqual([]);
            expect(reading.protectedTrackIds).toEqual(trackIds);
        });

        it('still refuses an unbound selection phrase closed by intact', () => {
            expect(unresolvedIn('turn Keys down 3 dB; keep the selected track intact')).toEqual(['the selected track']);
        });

        it.each(['keep the Low End intact', 'keep the groove intact', 'keep the Ghost intact'])(
            'protects nothing and refuses nothing in "%s"',
            (protection) => {
                expect(readExplicitProtections(`turn Keys down 3 dB; ${protection}`, context)).toEqual(NOTHING);
            }
        );
    });

    describe('a protection verb after a semicolon or colon is a request', () => {
        it.each(['turn Drums down 3 dB; Leave Strings alone', 'turn Drums down 3 dB: Keep Strings unchanged'])(
            'protects the group in "%s"',
            (prompt) => {
                expect(readExplicitProtections(prompt, context)).toEqual({
                    ...NOTHING,
                    protectedTrackIds: ['vca-strings', keys.id, bass.id],
                });
            }
        );

        it('protects the selected track in "turn Bass down 3 dB; Leave the selected track alone"', () => {
            const bassSelected: ProjectContext = { ...context, selectedTrackId: bass.id };

            expect(
                readExplicitProtections('turn Bass down 3 dB; Leave the selected track alone', bassSelected)
            ).toEqual({
                ...NOTHING,
                protectedTrackIds: [bass.id],
            });
        });
    });

    describe('rules the closed forms leave unpinned', () => {
        it('reads a selection phrase only in a closed form, so "leave this track" with no closer binds nothing', () => {
            expect(readExplicitProtections('turn Keys down 3 dB and leave this track', keysSelected)).toEqual(NOTHING);
            expect(unresolvedIn('turn Keys down 3 dB and leave this track')).toEqual([]);
        });

        it('maps "faders" to the gain control of the selected track', () => {
            expect(readExplicitProtections("keep the selected track's faders as is", drumsSelected)).toEqual({
                ...NOTHING,
                protectedControls: [{ trackId: drums.id, actionTypes: ['setTrackGain'] }],
            });
        });

        it('lets a carve-out name a control of the target without protecting anything but what it follows', () => {
            const prompt = 'turn Drums down 3 dB, pan Drums left 20% and leave Bass alone except its pan';

            // "its pan" reads as a selection phrase, not a carved-out control, so Bass stays protected whole.
            expect(readExplicitProtections(prompt, context)).toEqual({
                ...NOTHING,
                protectedTrackIds: [bass.id],
                namedTrackIds: [bass.id],
                protectedNameRanges: [{ start: prompt.indexOf('Bass'), end: prompt.indexOf('Bass') + 'Bass'.length }],
            });
        });
    });

    describe('a kind form whose name is a variant of one project object binds to it', () => {
        it.each(['leave the Vocal track alone', "don't touch the Vocal track", 'leave the vocal track alone'])(
            'protects Vocals in "%s"',
            (protection) => {
                expect(readExplicitProtections(`turn Keys down 3 dB; ${protection}`, context)).toEqual({
                    ...NOTHING,
                    protectedTrackIds: [vocals.id],
                    namedTrackIds: [vocals.id],
                });
            }
        );

        it('binds a VCA group variant to its VCA track and member tracks', () => {
            expect(readExplicitProtections('turn Drums down 3 dB; leave the String group alone', context)).toEqual({
                ...NOTHING,
                protectedTrackIds: ['vca-strings', keys.id, bass.id],
                namedTrackIds: ['vca-strings', keys.id, bass.id],
            });
        });

        it('leaves a bare word that is a variant alone', () => {
            expect(readExplicitProtections('turn Keys down 3 dB; leave the Vocal alone', context)).toEqual(NOTHING);
        });
    });

    describe("otherwise exempts the request's own targets", () => {
        it.each([
            'turn Drums down 3 dB; leave the Drums untouched otherwise',
            'lower the Drums by 2 dB and leave the Drums alone otherwise',
        ])('protects nothing in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context)).toEqual(NOTHING);
        });

        it('still protects what the request does not target', () => {
            expect(
                readExplicitProtections('turn Drums down 3 dB; leave Keys alone otherwise', context).protectedTrackIds
            ).toEqual([keys.id]);
            expect(
                readExplicitProtections('turn Drums down 3 dB; leave the Drums alone', context).protectedTrackIds
            ).toEqual([drums.id]);
        });
    });

    describe('a capital at a sentence start carries no signal in a kind form', () => {
        it.each([
            'Ghost track stays as is, turn Keys down 3 dB',
            'turn Keys down 3 dB. Ghost track stays as is.',
            'turn Keys down 3 dB; Ghost send stays as is',
            'turn the Drums down 3 dB; Overall level stays the same.',
            'turn the Drums down 3 dB: Kick level unchanged',
            'TURN THE DRUMS DOWN 3 DB AND KEEP THE OVERALL LEVEL THE SAME',
            'TURN THE DRUMS DOWN 3 DB AND LEAVE THE KICK FADER ALONE',
        ])('finds nothing unresolved in "%s"', (prompt) => {
            expect(unresolvedIn(prompt)).toEqual([]);
        });
    });

    describe('an object form names a project object only in a closed protection', () => {
        it.each([
            'turn the Drums down 3 dB and keep the Kick level punchy',
            'turn the Drums down 3 dB and keep the Pad volume low',
            'turn the Drums down 3 dB and keep an eye on the Kick level',
            'turn the Drums down 3 dB to keep the Kick level from clipping',
            'turn the Drums down 3 dB and keep the LUFS level under -14',
            'turn the Drums down 3 dB and keep the Lead fader moving',
            'turn the Drums down 3 dB and keep the next one',
            'turn the Drums down 3 dB and leave the Kick fader where it is',
            'turn the Drums down 3 dB and keep the Snare level at -6 dB',
        ])('finds nothing unresolved in "%s"', (prompt) => {
            expect(unresolvedIn(prompt)).toEqual([]);
        });

        it('still refuses the same form once a closing word closes it', () => {
            expect(unresolvedIn('turn the Drums down 3 dB and keep the Kick level as is')).toEqual(['Kick']);
            expect(unresolvedIn('turn the Drums down 3 dB and leave the next one alone')).toEqual(['next one']);
        });
    });

    describe('a control names an object form only after the name', () => {
        it.each([
            'keep the Gain Staging as is',
            'keep the Gain Reduction the same',
            "don't change the Pan Law",
            'leave the Volume Automation alone',
            'keep the Level Matching as is',
        ])('finds nothing unresolved in "turn the Drums down 3 dB; %s"', (protection) => {
            expect(unresolvedIn(`turn the Drums down 3 dB and ${protection}`)).toEqual([]);
        });

        it('still refuses a possessive or trailing control of an unknown name', () => {
            expect(unresolvedIn("turn the Drums down 3 dB and leave Ghost's faders alone")).toEqual(['Ghost']);
            expect(unresolvedIn('turn the Drums down 3 dB and keep the Kick volume as is')).toEqual(['Kick']);
        });
    });

    describe('an object on a track never protects the whole track', () => {
        it.each([
            'turn Drums down 3 dB but leave the Drums clip alone',
            "turn Drums down 3 dB but don't move the Drums plugin",
            'turn Drums down 3 dB but keep the Drums device as is',
        ])('protects nothing in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context)).toEqual(NOTHING);
        });

        it('keeps only the output routing for an output', () => {
            expect(readExplicitProtections('turn Drums down 3 dB but leave the Drums output alone', context)).toEqual({
                ...NOTHING,
                protectedControls: [{ trackId: drums.id, actionTypes: ['setTrackOutput'] }],
            });
            expect(
                readExplicitProtections('turn Drums down 3 dB but leave the Drums routing alone', context)
            ).toMatchObject({ protectedTrackIds: [drums.id] });
        });
    });

    describe('every control a protection lists binds its owner', () => {
        it.each([
            ['leave the fader and pan of the selected track alone', ['setTrackGain', 'setTrackPan']],
            ["leave the selected track's pan and fader alone", ['setTrackPan', 'setTrackGain']],
        ])('keeps both controls of the selected track in "%s"', (protection, actionTypes) => {
            expect(readExplicitProtections(`turn Keys down 3 dB; ${protection}`, drumsSelected)).toEqual({
                ...NOTHING,
                protectedControls: [{ trackId: drums.id, actionTypes }],
            });
        });

        it.each([
            ['leave the fader and the pan of Vocals alone', ['setTrackGain', 'setTrackPan']],
            ['do not change pan, solo, and fader of Vocals', ['setTrackPan', 'soloTrack', 'setTrackGain']],
            ['leave the Vocals pan and fader alone', ['setTrackPan', 'setTrackGain']],
        ])('keeps every control of Vocals in "%s"', (protection, actionTypes) => {
            expect(readExplicitProtections(`turn Keys down 3 dB; ${protection}`, context)).toEqual({
                ...NOTHING,
                protectedControls: [{ trackId: vocals.id, actionTypes }],
            });
        });

        it('never narrows a whole-track protection to a control listed beside it', () => {
            const prompt = 'turn Keys down 3 dB; leave Vocals and the fader alone';
            const start = prompt.indexOf('Vocals');

            expect(readExplicitProtections(prompt, context)).toEqual({
                ...NOTHING,
                protectedTrackIds: [vocals.id],
                namedTrackIds: [vocals.id],
                protectedNameRanges: [{ start, end: start + 'Vocals'.length }],
            });
        });
    });

    describe('a carve-out of controls exempts them from the track a protection keeps', () => {
        it.each([
            'turn the Drums down 3 dB and leave the Drums alone except for the fader',
            'turn the Drums down 3 dB and keep the Drums unchanged other than the gain',
            'turn the Drums down 3 dB and keep the Drums as is apart from the level',
        ])('keeps every other operation on Drums in "%s"', (prompt) => {
            const reading = readExplicitProtections(prompt, context);

            expect(reading.protectedTrackIds).toEqual([]);
            expect(reading.protectedControls).toEqual([
                {
                    trackId: drums.id,
                    actionTypes: [],
                    exceptActionTypes: ['setTrackGain'],
                },
            ]);
        });
    });

    describe('otherwise before a protection, or a carve-out of the request, reads as otherwise after it', () => {
        it.each([
            'turn the Drums down 3 dB but otherwise leave the Drums alone',
            'turn the Drums down 3 dB; otherwise leave the Drums untouched',
            'turn the Drums down 3 dB, other than that leave the Drums alone',
            'turn the Drums down 3 dB, apart from that keep the Drums as is',
            'turn the Drums down 3 dB and leave the Drums alone besides that',
        ])('protects nothing in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context)).toEqual(NOTHING);
        });

        it('still protects a track named after a carve-out', () => {
            expect(
                readExplicitProtections(
                    'turn the Drums down 3 dB and leave Keys alone except this track',
                    drumsSelected
                ).protectedTrackIds
            ).toEqual([keys.id]);
        });
    });

    describe('a capitalized protection verb after a conjunction is a request', () => {
        it('protects the Drum Bus in "Turn the Drums down 3 dB but Keep the Drum Bus unchanged"', () => {
            expect(
                readExplicitProtections('Turn the Drums down 3 dB but Keep the Drum Bus unchanged', context)
                    .protectedTrackIds
            ).toEqual([drumBus.id]);
        });
    });

    describe('a capitalized protection verb after a comma or dash is a request', () => {
        it.each([
            'Turn the Drums down 3 dB, Keep the Drum Bus alone',
            'Turn the Drums down 3 dB - Keep the Drum Bus alone',
            'Turn the Drums down 3 dB — Keep the Drum Bus alone',
            'Turn the Drums down 3 dB, keep the Drum Bus unchanged',
        ])('protects the Drum Bus in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual([drumBus.id]);
        });
    });

    describe('reading rules each pinned by one row', () => {
        const synthsBus = createTrack('track-synths', 'Synths', { kind: 'bus' });
        const keysBus = createTrack('track-keys-bus', 'Keys', { kind: 'bus' });
        const horns: ProjectContext = {
            ...context,
            tracks: [
                ...context.tracks
                    .filter((track) => track.id !== 'vca-strings')
                    .map((track) => (track.id === keys.id ? { ...track, vcaGroupId: 'vca-horns' } : track)),
                synthsBus,
                createTrack('vca-horns', 'Horns', { kind: 'vca' }),
            ],
        };

        it('closes a protection with no verb on intact only after a state verb', () => {
            expect(readExplicitProtections('Turn the Drums down 3 dB but the Drum Bus intact', context)).toEqual(
                NOTHING
            );
            expect(
                readExplicitProtections('Turn the Drums down 3 dB but the Drum Bus stays intact', context)
                    .protectedTrackIds
            ).toEqual([drumBus.id]);
        });

        it('binds a track kind form to a bus whose name is its variant', () => {
            expect(readExplicitProtections('turn the Drums down 3 dB and leave the Synth track alone', horns)).toEqual({
                ...NOTHING,
                protectedTrackIds: [synthsBus.id],
                namedTrackIds: [synthsBus.id],
            });
        });

        it('refuses a kind form whose variant names two objects', () => {
            const twoKeys: ProjectContext = { ...context, tracks: [...context.tracks, keysBus] };

            expect(unresolvedIn('turn the Drums down 3 dB and leave the Key track alone', twoKeys)).toEqual(['Key']);
        });

        it.each(['leave the Horn VCA alone', 'leave the Horn VCA group alone'])(
            'binds "%s" to the Horns VCA track and group members',
            (protection) => {
                expect(readExplicitProtections(`turn the Drums down 3 dB and ${protection}`, horns)).toEqual({
                    ...NOTHING,
                    protectedTrackIds: ['vca-horns', keys.id],
                    namedTrackIds: ['vca-horns', keys.id],
                });
            }
        );

        it('refuses a control on an unknown name', () => {
            expect(unresolvedIn('turn the Drums down 3 dB and leave the faders on Ghost alone')).toEqual(['Ghost']);
        });
    });

    describe('a held state closes a protection at the clause end (#7463)', () => {
        const request = (protection: string) => `turn the Drums down 3 dB and ${protection}`;

        it.each([
            'keep Bass locked',
            'leave Bass frozen',
            'keep Bass fixed',
            'keep Bass safe',
            'Bass remains fixed',
            'the Bass stays locked',
            'keep Bass as they were',
            'keep Bass as it was',
        ])('protects the named track in "%s"', (protection) => {
            expect(readExplicitProtections(request(protection), context).protectedTrackIds).toEqual([bass.id]);
        });

        it('protects the controls a named fader holds', () => {
            expect(readExplicitProtections(request('keep the Bass fader locked'), context).protectedControls).toEqual([
                { trackId: bass.id, actionTypes: ['setTrackGain'] },
            ]);
        });

        it.each([
            'keep the drums locked and the bass locked',
            'keep Drums locked, Bass fixed',
            'keep Drums fixed and Bass as it was',
            'keep the Drums locked, the Bass fixed',
        ])('protects every member of the list in "%s"', (protection) => {
            const read = readExplicitProtections(`turn the Keys down 3 dB and ${protection}`, context);

            expect(read.protectedTrackIds).toHaveLength(2);
            expect(read.protectedTrackIds).toEqual(expect.arrayContaining([drums.id, bass.id]));
            expect(read.unresolved).toEqual([]);
        });

        it('leaves a member with words after the held state as it was read', () => {
            const read = readExplicitProtections(
                'turn the Keys down 3 dB and keep Drums locked to the grid and Bass locked',
                context
            );

            expect(read.protectedTrackIds).toEqual([bass.id]);
            expect(read.unresolved).toEqual([]);
            expect(read.unreadHeldClauses).toEqual(['keep Drums locked to the grid and Bass locked']);
        });

        it.each([
            'turn the Vocals down 3 dB (keep the Vocals locked)',
            'turn the Vocals down 3 dB [keep the Vocals locked]',
            'turn the Vocals down 3 dB and keep the Vocals locked...',
            'turn the Vocals down 3 dB and keep the Vocals locked\u2026',
            'turn the Vocals down 3 dB and keep the Vocals locked.',
            'turn the Vocals down 3 dB and (keep the Vocals frozen).',
            'turn the Vocals down 3 dB {keep the Vocals locked}',
            'turn the Vocals down 3 dB and keep the Vocals locked"',
            "turn the Vocals down 3 dB and keep the Vocals locked'",
            'turn the Vocals down 3 dB and keep the Vocals locked\u201D',
            'turn the Vocals down 3 dB and keep the Vocals locked\u2019',
            'turn the Vocals down 3 dB and keep the Vocals locked\u00BB',
        ])('closes on a held state followed by closing marks in "%s"', (prompt) => {
            expect(readExplicitProtections(prompt, context).protectedTrackIds).toEqual([vocals.id]);
        });

        it.each([
            ['turn Drums down 3 dB (keep Vocals locked)', 'keep Vocals locked)'],
            ['turn Drums down 3 dB, keep Vocals locked...', 'keep Vocals locked..'],
        ])('resolves the clause of a held state followed by closing marks in "%s"', (prompt, clause) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.protectedTrackIds).toEqual([vocals.id]);
            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.resolvedTrackClauses.map(({ start, end }) => prompt.slice(start, end))).toEqual([clause]);
        });

        it.each([
            'the mix is great; Keys stay locked',
            'the mix is great! Keys stay locked',
            'the mix is great? Keys stay locked',
        ])('protects the track a stay clause names after a sentence boundary in "%s"', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.protectedTrackIds).toEqual([keys.id]);
            expect(read.unreadHeldClauses).toEqual([]);
        });

        it.each([
            'turn the Vocals down 3 dB and keep the Vocals locked \u274C',
            'turn the Vocals down 3 dB and keep the Vocals locked - for the intro',
            'turn the Vocals down 3 dB and keep the Vocals locked*',
            'turn the Vocals down 3 dB and keep the Vocals locked ok',
            'turn the Vocals down 3 dB and keep the Vocals locked for me',
        ])('leaves a held state followed by a qualifying mark or word unclosed in "%s"', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.protectedTrackIds).toEqual([]);
            expect(read.unresolved).toEqual([]);
            expect(read.unreadHeldClauses).toEqual(['keep the Vocals locked']);
        });

        it.each([
            ['turn the Vocals down 3 dB and the Vocals stay locked and Keys stay locked'],
            ['turn the Vocals down 3 dB; the Vocals stays locked, the Keys stays locked'],
            ['turn the Vocals down 3 dB and the Vocals should stay frozen and Keys must remain fixed'],
        ])('protects every member of a list of stay clauses in "%s"', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.protectedTrackIds).toHaveLength(2);
            expect(read.protectedTrackIds).toEqual(expect.arrayContaining([vocals.id, keys.id]));
            expect(read.unresolved).toEqual([]);
        });

        it.each([
            ['keep Drums locked and Bass stays locked', [drums.id, bass.id]],
            ['keep Bass safe, the Drums stay locked', [bass.id, drums.id]],
            ['keep Bass safe, the Drums stays locked, the Keys remain fixed', [bass.id, drums.id, keys.id]],
        ])('protects every member when the last one has a stay verb in "%s"', (protection, expected) => {
            const read = readExplicitProtections(`turn the Vocals down 3 dB and ${protection}`, context);

            expect(read.protectedTrackIds).toHaveLength(expected.length);
            expect(read.protectedTrackIds).toEqual(expect.arrayContaining(expected));
            expect(read.unresolved).toEqual([]);
        });

        it.each([
            'keep Drums unchanged and Bass locked',
            'keep Drums unchanged, Bass locked',
            'keep Drums unchanged and Bass untouched',
            'keep Drums as it was and Bass unchanged',
            'keep Drums locked and Bass unchanged',
            'keep Drums unchanged and Bass stays unchanged',
            'leave Drums alone and Bass locked',
        ])('continues a closed list across a later closed member in "%s"', (protection) => {
            const read = readExplicitProtections(`turn the Keys down 3 dB and ${protection}`, context);

            expect(read.protectedTrackIds).toHaveLength(2);
            expect(read.protectedTrackIds).toEqual(expect.arrayContaining([drums.id, bass.id]));
            expect(read.unresolved).toEqual([]);
        });

        it.each([
            'keep Drums unchanged and lower the Bass',
            'keep Drums unchanged and Bass louder',
            'keep Drums unchanged and Bass at -6 dB',
        ])('protects only the closed member when nothing later closes in "%s"', (protection) => {
            const read = readExplicitProtections(`turn the Keys down 3 dB and ${protection}`, context);

            expect(read.protectedTrackIds).toEqual([drums.id]);
        });

        it.each([
            ['keep Drums unchanged and mute Bass and Vocals unchanged', [drums.id]],
            ['keep Drums unchanged, solo Bass, Vocals unchanged', [drums.id]],
            ['keep Drums unchanged and arm Bass and Vocals unchanged', [drums.id]],
            ['keep the Vocals locked and mute the Bass, the Drums locked', [vocals.id]],
            ['leave Drums alone and mute Bass, Vocals alone', [drums.id]],
        ])('stops a closed list at a member that states an action in "%s"', (protection, expected) => {
            const read = readExplicitProtections(`lower the Keys and ${protection}`, context);

            expect(read.protectedTrackIds).toHaveLength(expected.length);
            expect(read.protectedTrackIds).toEqual(expect.arrayContaining(expected));
            expect(read.protectedControls.filter((control) => control.trackId === bass.id)).toEqual([]);
            expect(read.unresolved).toEqual([]);
        });

        it.each(['keep the Drums locked to the grid and mute the Bass', 'the Drums are frozen and mute the Bass'])(
            'closes nothing when a held word is not clause-final in "%s"',
            (protection) => {
                const read = readExplicitProtections(`lower the Keys and ${protection}`, context);

                expect(read.protectedTrackIds).toEqual([]);
                expect(read.protectedControls).toEqual([]);
            }
        );

        it('closes a clause-final held word before a member that states an action', () => {
            const read = readExplicitProtections(
                'lower the Keys and keep the Vocals locked and mute the Bass',
                context
            );

            expect(read.protectedTrackIds).toEqual([vocals.id]);
            expect(read.protectedControls.filter((control) => control.trackId === bass.id)).toEqual([]);
        });

        it.each([
            'keep Drums locked please and Bass locked',
            'keep Drums locked now and Bass locked',
            'keep Drums locked too and Bass locked too',
            'keep Drums unchanged please and Bass unchanged',
        ])('continues a closed list past a filler word after a member in "%s"', (protection) => {
            const read = readExplicitProtections(`turn the Keys down 3 dB and ${protection}`, context);

            expect(read.protectedTrackIds).toHaveLength(2);
            expect(read.protectedTrackIds).toEqual(expect.arrayContaining([drums.id, bass.id]));
            expect(read.unresolved).toEqual([]);
        });

        it.each([
            ['keep the Drums locked, and mute the Bass', [drums.id]],
            ['keep Bass locked, and mute Keys', [bass.id]],
            ['keep Bass fixed, and solo Keys', [bass.id]],
            ['keep Bass locked, please, and mute Keys', [bass.id]],
            ['keep the Drums locked and then mute the Bass', [drums.id]],
            ['keep Bass locked and mute Keys', [bass.id]],
        ])('closes a held word before a member opened by a conjunction in "%s"', (protection, expected) => {
            const read = readExplicitProtections(`turn the Vocals down 3 dB and ${protection}`, context);

            expect(read.protectedTrackIds).toEqual(expected);
            expect(read.protectedControls.filter((control) => control.trackId === keys.id)).toEqual([]);
            expect(read.unresolved).toEqual([]);
        });

        it.each([
            'keep Drums locked and fader of Bass locked',
            'leave Drums alone and fader of Bass locked',
            'keep Drums unchanged and fader of Bass locked',
            'keep Drums locked, pan and fader of Bass locked',
        ])('continues a list across a control noun that opens a member in "%s"', (protection) => {
            const read = readExplicitProtections(`turn the Keys down 3 dB and ${protection}`, context);

            expect(read.protectedTrackIds).toEqual([drums.id]);
            expect(read.protectedControls.map((control) => control.trackId)).toContain(bass.id);
            expect(read.protectedControls.flatMap((control) => control.actionTypes)).toContain('setTrackGain');
        });

        it('protects the Bass pan and fader in "keep Drums locked, pan and fader of Bass locked"', () => {
            const read = readExplicitProtections(
                'turn the Keys down 3 dB and keep Drums locked, pan and fader of Bass locked',
                context
            );
            const bassActions = read.protectedControls
                .filter((control) => control.trackId === bass.id)
                .flatMap((control) => control.actionTypes);

            expect(bassActions).toEqual(expect.arrayContaining(['setTrackPan', 'setTrackGain']));
        });

        it('continues a list across a sends control of another track', () => {
            const read = readExplicitProtections(
                'turn the Keys down 3 dB and keep Drums locked and sends of Bass locked',
                context
            );

            expect(read.protectedTrackIds).toEqual([drums.id]);
            expect(read.protectedControls).toEqual([{ trackId: bass.id, actionTypes: SEND_ACTIONS }]);
        });

        it.each(['keep Bass locked and pan Keys left', 'keep drums unchanged and mute bass and vocals unchanged'])(
            'protects no control of the track an action names in "%s"',
            (protection) => {
                const read = readExplicitProtections(`turn the Vocals down 3 dB and ${protection}`, context);

                expect(read.protectedControls.filter((control) => control.trackId === keys.id)).toEqual([]);
                expect(read.protectedTrackIds).toHaveLength(1);
                expect(read.protectedControls.filter((control) => control.trackId === bass.id)).toEqual([]);
            }
        );

        it.each([
            ['keep Drums locked and Bass and mute Keys', 'keep Drums locked'],
            ['keep Drums locked, Bass, and mute Keys', 'keep Drums locked'],
            ['keep Drums locked, Bass and solo Keys', 'keep Drums locked'],
            ['keep Drums locked, Bass, mute Keys', 'keep Drums locked'],
            ['keep Drums fixed, Bass, pan Keys left', 'keep Drums fixed'],
            ['keep Drums locked and the Bass and mute the Keys', 'keep Drums locked'],
            ['lower the Keys and keep Drums as they were and Bass and mute Vocals', 'keep Drums as they were'],
            ['keep Drums locked and Bass and arm Keys', 'keep Drums locked'],
        ])('refuses a name between a held word and an action rather than dropping it in "%s"', (protection, clause) => {
            const read = readExplicitProtections(`turn the Vocals down 3 dB and ${protection}`, context);

            expect(read.protectedTrackIds).not.toContain(bass.id);
            expect(read.unreadHeldClauses).toEqual([clause]);
            expect(read.protectedControls).toEqual([]);
        });

        it.each([
            ['keep Drums locked and mute Keys and Bass', [drums.id]],
            ['keep Bass locked, and mute Keys', [bass.id]],
            ['keep Drums locked, Bass locked and mute Keys', [drums.id, bass.id]],
        ])('closes a held word before an action that comes next in "%s"', (protection, expected) => {
            const read = readExplicitProtections(`turn the Vocals down 3 dB and ${protection}`, context);

            expect(read.protectedTrackIds).toEqual(expected);
            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.protectedControls.filter((control) => control.trackId === keys.id)).toEqual([]);
        });

        it.each([
            ['lower Keys and keep: Drums locked', 'keep: Drums locked'],
            ['lower Keys and keep:\n- Drums locked\n- Bass', 'keep:\n- Drums locked'],
        ])('refuses a protection verb before a colon rather than dropping it in "%s"', (prompt, clause) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.protectedTrackIds).toEqual([]);
            expect(read.unreadHeldClauses).toEqual([clause]);
        });

        it.each([
            ['lower Guitars and keep Drums locked: Bass is fine', [drums.id]],
            ['note: the loop is locked, keep Bass unchanged', [bass.id]],
        ])('keeps the protection and names no unread clause in "%s"', (prompt, expected) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.protectedTrackIds).toEqual(expected);
            expect(read.unreadHeldClauses).toEqual([]);
        });

        it('reads a line break inside a protection as part of its clause', () => {
            const read = readExplicitProtections('turn the Vocals down 3 dB and keep Drums and\nBass locked', context);

            expect(read.protectedTrackIds).not.toContain(vocals.id);
            expect(read.unreadHeldClauses).toEqual(['keep Drums and\nBass locked']);
        });

        it('leaves a held word after a line break with no protection verb to the copula exemption', () => {
            const read = readExplicitProtections(
                'turn the Vocals down 3 dB and keep going\nthe loop is locked',
                context
            );

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.protectedTrackIds).toEqual([]);
        });

        it('ends a clause at a line break, so an action on the next line protects nothing', () => {
            const read = readExplicitProtections('turn the Vocals down 3 dB and keep Drums locked\nmute Bass', context);

            expect(read.protectedTrackIds).toEqual([drums.id]);
            expect(read.protectedTrackIds).not.toContain(bass.id);
            expect(read.protectedControls.filter((control) => control.trackId === bass.id)).toEqual([]);
        });

        it('names the clause when a held word is followed by "to the grid" before a conjunction action', () => {
            const read = readExplicitProtections(
                'turn the Vocals down 3 dB and keep the drums locked to the grid and mute the bass',
                context
            );

            expect(read.unreadHeldClauses).toEqual(['keep the drums locked']);
            expect(read.protectedTrackIds).toEqual([]);
            expect(read.protectedControls).toEqual([]);
        });

        it.each([
            ['keep Bass locked yet mute Keys', 'keep Bass locked'],
            ['keep Bass locked while muting Keys', 'keep Bass locked'],
            ['keep the Vocals safe from clipping', 'keep the Vocals safe'],
        ])('names the unread held clause and protects nothing in "%s"', (protection, clause) => {
            const read = readExplicitProtections(`turn the Keys down 3 dB and ${protection}`, context);

            expect(read.unreadHeldClauses).toEqual([clause]);
            expect(read.protectedTrackIds).toEqual([]);
            expect(read.protectedControls).toEqual([]);
        });

        it.each([
            ['keep the Overall Level locked', 'keep the Overall Level locked'],
            ['keep the Overall Level frozen', 'keep the Overall Level frozen'],
            ['keep the Overall Level fixed', 'keep the Overall Level fixed'],
            ['keep the Overall Level as it was', 'keep the Overall Level as it was'],
        ])('names a held word closing a protection that binds nothing unread in "%s"', (protection, clause) => {
            const read = readExplicitProtections(`turn the Bass down 3 dB; ${protection}`, context);

            expect(read.unreadHeldClauses).toEqual([clause]);
        });

        it('reads "keep the Kick level locked" as an unbound Kick reference, which already refuses', () => {
            const read = readExplicitProtections('turn the Bass down 3 dB; keep the Kick level locked', context);

            expect(read.unresolved).toEqual(['Kick']);
            expect(read.unreadHeldClauses).toEqual([]);
        });

        it.each([
            ['turn the Bass down 3 dB; keep the Overall Level unchanged', []],
            ['turn the Vocals down 3 dB; keep Bass locked', [bass.id]],
        ])('names no unread held clause in "%s"', (prompt, protectedTrackIds) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.protectedTrackIds).toEqual(protectedTrackIds);
        });

        it.each([
            'keep Bass locked, and mute Keys',
            'keep Bass locked, ok and mute Keys',
            'keep Bass locked but mute Keys',
            'keep the Drums locked, and mute the Bass',
            'keep Drums unchanged and Bass locked',
            'keep Drums locked and fader of Bass locked',
            'make sure the loop is locked',
            'the Drums are frozen, keep the Bass unchanged',
            'keep going until the loop is locked',
            'keep Keys Locked unchanged',
            'keep "locked" unchanged',
        ])('names no unread held clause in "%s"', (protection) => {
            const lockedKeys = createTrack('track-keys-locked', 'Keys Locked');
            const project = { ...context, tracks: [...context.tracks, lockedKeys] };

            expect(readExplicitProtections(`turn the Vocals down 3 dB and ${protection}`, project)).toMatchObject({
                unreadHeldClauses: [],
            });
        });

        it.each([
            [
                'lower Vocals 3 dB and keep the Overall Level locked and Bass locked',
                // One list's nested prefixes quote the same words, so only the longest clause is reported.
                ['keep the Overall Level locked and Bass locked'],
            ],
            [
                'lower Vocals 3 dB and keep the loud Vocals and Drums locked and Bass locked',
                ['keep the loud Vocals and Drums locked and Bass locked'],
            ],
            ['lower Vocals 3 dB and keep Bass locked and Lead locked', ['keep Bass locked and Lead locked']],
            ['lower Vocals 3 dB and keep Bass and the mix level locked', ['keep Bass and the mix level locked']],
        ])('names a clause-final or member-unread held word in "%s"', (prompt, clauses) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual(clauses);
        });

        it.each([
            ['keep the Bass pan locked to the grid', ['keep the Bass pan locked']],
            ['keep Drums locked to the grid and mute the bass', ['keep Drums locked']],
            ['keep the Bass trim locked to the grid', ['keep the Bass trim locked']],
        ])('still names the held word a control noun or a name leaves unread in "%s"', (prompt, clauses) => {
            expect(readExplicitProtections(prompt, context).unreadHeldClauses).toEqual(clauses);
        });

        it.each([
            'keep the kick punchy with fixed attack and release',
            'keep the vocal natural with safe headroom',
            'keep it warm with safe saturation',
            'keep it natural with fixed ratio',
            'keep the vocals loud with a fixed limiter',
        ])('reads a bare held adjective before a noun as attributive in "%s"', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.unresolved).toEqual([]);
            expect(read.protectedTrackIds).toEqual([]);
        });

        it.each([
            ['keep the drums locked during the chorus', ['keep the drums locked']],
            ['keep this locked since I like it', ['keep this locked']],
        ])('still names a held word after an object or a pronoun object in "%s"', (prompt, clauses) => {
            expect(readExplicitProtections(prompt, context).unreadHeldClauses).toEqual(clauses);
        });

        it('protects the pan a locked control names as it does an unchanged one', () => {
            const locked = readExplicitProtections('keep the Bass pan locked', context);
            const unchanged = readExplicitProtections('keep the Bass pan unchanged', context);

            expect(locked.unreadHeldClauses).toEqual([]);
            expect(locked.protectedControls).not.toEqual([]);
            expect(locked.protectedControls).toEqual(unchanged.protectedControls);
            expect(locked.protectedTrackIds).toEqual(unchanged.protectedTrackIds);
        });

        it.each([
            'set the delay to fixed',
            'make the click safe',
            'make the master safe',
            'set pan to fixed',
            'make the Bass fixed',
            'set the Bass to locked',
            'record the Keys fixed',
            'quantize the Drums to fixed',
            'render it as it was',
            'export the mix as it was',
            'duplicate the Bass as it was',
            'bounce Drums as they were',
            'make the Vocals sound as they were',
            'turn the Bass down 3 dB so it sounds as it was',
            'bring Vocals up so it feels as it was',
            'play the Drums and make them safe',
            'add a fixed delay',
            'bounce the drums so the timing is locked',
            "freeze the Keys so they're frozen",
            'put the Drums back as it was',
            'use a fixed gain on Vocals',
            'restore the Drums as they were',
            'set Bass back as it was',
            "turn the Bass down so it's safe",
            'apply EQ to all frozen tracks',
            'mute the Keys on locked clips',
            'put Bass and Keys back as they were',
            'restore Bass and Keys as they were',
            'set Bass and Keys fixed',
            'make the master and Bass safe',
            'record with the click locked',
            'loop Drums with the click locked',
            'skip locked tracks',
            'ignore locked tracks',
            'leave the reverb on and render it as it was',
            'keep going and record with the click locked',
            'Keep the tempo steady and use a fixed tempo',
            'keep the vocals loud with a fixed limiter',
            'preserve the vibe and add a fixed delay to Keys',
            'keep the energy up, then print Bass as it was recorded',
            'keep the mix loud and quantize the drums to a fixed grid',
        ])('refuses nothing and protects nothing in the ordinary request "%s"', (prompt) => {
            const project = {
                ...context,
                tracks: [...context.tracks, createTrack('track-delay', 'Delay'), createTrack('track-master', 'Master')],
            };
            const read = readExplicitProtections(prompt, project);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.unresolved).toEqual([]);
        });

        it('reads a held word an exclusion word selects as no unread clause beside a real protection', () => {
            const read = readExplicitProtections(
                'Insert a compressor after EQ on every bass track, excluding frozen tracks, and keep Guitar unchanged',
                context
            );

            expect(read.unreadHeldClauses).toEqual([]);
        });

        it('still protects Bass beside an unread Overall Level clause', () => {
            const read = readExplicitProtections(
                'lower Vocals 3 dB and keep the Overall Level locked and Bass locked',
                context
            );

            expect(read.protectedTrackIds).toEqual([bass.id]);
        });

        it.each([
            'keep Drums unchanged and Bass locked',
            'keep Bass locked and Drums unchanged',
            'keep Drums, Bass, and Keys locked',
            'Bass stays locked',
            "turn the Bass down so it's safe",
            'turn the Bass down so it\u2019s safe',
            "they're locked",
            'add a fixed delay to Keys',
        ])('names no unread held clause in the clause-final form "%s"', (protection) => {
            expect(readExplicitProtections(`lower Vocals 3 dB and ${protection}`, context).unreadHeldClauses).toEqual(
                []
            );
        });

        it('keeps a track whose name ends in a stay word whole', () => {
            const bassStays = createTrack('track-bass-stays', 'Bass Stays');
            const project = { ...context, tracks: [...context.tracks, bassStays] };
            const read = readExplicitProtections(
                'turn the Vocals down 3 dB and keep Drums locked and Bass Stays locked',
                project
            );

            expect(read.protectedTrackIds).toHaveLength(2);
            expect(read.protectedTrackIds).toEqual(expect.arrayContaining([drums.id, bassStays.id]));
            expect(read.unresolved).toEqual([]);
        });

        it('reports a named fader that binds to no track', () => {
            expect(unresolvedIn(request('keep the Kick fader locked'))).toEqual(['Kick']);
        });

        it('binds a selection phrase and reports it unbound with nothing selected', () => {
            expect(readExplicitProtections(request('keep this track frozen'), drumsSelected).protectedTrackIds).toEqual(
                [drums.id]
            );
            expect(unresolvedIn(request('keep this track frozen'))).toEqual(['this track']);
        });

        it.each([
            'put the Drums back as it was',
            'restore the Drums as they were',
            'set Bass back as it was',
            'put Bass back as it was',
        ])('reads a restore as no protection and no unread held clause in "%s"', (restore) => {
            const read = readExplicitProtections(request(restore), context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.protectedTrackIds).toEqual([]);
            expect(read.protectedControls).toEqual([]);
        });

        it.each(['keep Bass locked to the grid', 'Bass is locked', 'the Bass is frozen', 'put Bass back as it was'])(
            'reads no protection in "%s"',
            (protection) => {
                const read = readExplicitProtections(request(protection), context);

                expect(read.protectedTrackIds).toEqual([]);
                expect(read.protectedControls).toEqual([]);
                expect(read.unresolved).toEqual([]);
            }
        );

        it.each([
            'keep the vocals I just recorded as they were',
            'keep the Vocals I recorded locked',
            'keep the vocals I loaded frozen',
            'keep the drum set locked',
            'keep the guitar loop frozen',
            'keep the loop locked',
            'keep the final cut as it was',
            'keep the new render safe',
            'keep the Vocals record safe',
            'keep vocals and the set of drums frozen',
            'keep the drums and the track set locked',
            'keep these locked',
            'keep those frozen',
            'keep that as it was',
            'keep all of these locked',
        ])('never drops the held word of "%s" silently', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(
                read.unreadHeldClauses.length + read.protectedTrackIds.length + read.unresolved.length
            ).toBeGreaterThan(0);
        });

        it.each([
            'keep the vocals I just recorded as they were',
            'keep the Vocals I recorded locked',
            'keep the vocals I loaded frozen',
            'keep the drum set locked',
            'keep the guitar loop frozen',
            'keep the loop locked',
            'keep the final cut as it was',
            'keep the new render safe',
            'keep the Vocals record safe',
            'keep these locked',
            'keep those frozen',
            'keep that as it was',
            'keep all of these locked',
        ])('refuses the held word of "%s" through unreadHeldClauses', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([prompt]);
        });

        it.each(['keep vocals and the set of drums frozen', 'keep the drums and the track set locked'])(
            'refuses the whole of "%s" through unreadHeldClauses, never by protecting one member',
            (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([prompt]);
            }
        );

        it.each([
            ['keep this locked since I like it', 'keep this locked'],
            ['keep these safe during the mixdown', 'keep these safe'],
            ['keep that fixed if possible', 'keep that fixed'],
            ['keep those frozen when I bounce', 'keep those frozen'],
            ['lower the Guitar and keep these locked during the chorus', 'keep these locked'],
            ['keep this locked unless I say otherwise', 'keep this locked'],
        ])('refuses the pronoun object of "%s" through its own clause', (prompt, clause) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([clause]);
        });

        it.each([
            ['keep the drum set locked during the chorus', 'keep the drum set locked'],
            ['keep the drum loop locked during the chorus', 'keep the drum loop locked'],
            ['keep the vocals I recorded locked during the chorus', 'keep the vocals I recorded locked'],
            ['keep Bass and drum set locked tonight', 'keep Bass and drum set locked'],
            ['keep Vocals and print safe tonight', 'keep Vocals and print safe'],
            ['keep the vocals and record locked during the chorus', 'keep the vocals and record locked'],
            ['keep the vocals locked--lower the guitars', 'keep the vocals locked'],
            ['keep the vocals locked-lower the guitars', 'keep the vocals locked-lower'],
            ['keep the vocals locked-in', 'keep the vocals locked-in'],
            ['keep each locked during the chorus', 'keep each locked'],
            ['keep all of those locked tonight', 'keep all of those locked'],
        ])('never lets a held-word exemption silence the protection of "%s"', (prompt, clause) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).not.toEqual([]);
            expect(read.unreadHeldClauses).toEqual([clause]);
        });

        it.each([
            ['keep it loud and use fixed release times', ['keep it loud and use fixed']],
            ['keep the kick punchy and set fixed attack and release times', ['keep the kick punchy and set fixed']],
            ['keep the vocal natural and apply safe limiting', ['keep the vocal natural and apply safe']],
            ['keep the vocal clean and add safe headroom', ['keep the vocal clean and add safe']],
            ['keep the Vocals up because the tempo is fixed', ['keep the Vocals up because the tempo is fixed']],
        ])(
            'refuses "%s" as a fail-safe follow-up rather than reading an action verb as attributive',
            (prompt, clauses) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual(clauses);
            }
        );

        it.each([
            ['lower the Guitar but keep Keys sounding as it was', 'keep Keys sounding as it was'],
            ['lower the Guitar but leave Keys sounding as it was', 'leave Keys sounding as it was'],
            ['lower the Guitar but keep the vocals sounding as they were', 'keep the vocals sounding as they were'],
            ['lower the Guitar but keep Keys looking as it was', 'keep Keys looking as it was'],
            ['lower the Guitar but keep Keys feeling fixed', 'keep Keys feeling fixed'],
            ['lower the Guitar but keep Keys being locked', 'keep Keys being locked'],
        ])('refuses the -ing linking verb protection of "%s" through its own clause', (prompt, clause) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([clause]);
        });

        it('refuses a list protection phrased with an -ing linking verb rather than dropping Bass', () => {
            const read = readExplicitProtections(
                'lower the Guitar but keep Keys and Bass sounding as they were',
                context
            );

            expect(read.unreadHeldClauses).not.toEqual([]);
        });

        it.each([
            'it sounds as it was',
            'keep it simple, the mix sounds as it was',
            'keep the vocals loud with a fixed limiter',
        ])('still reads nothing in the finite linking verb of "%s"', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.protectedTrackIds).toEqual([]);
        });

        it.each([
            'keep the vocals bright with a fixed-gain limiter',
            'keep the pad wide with fixed-frequency chorus',
            'keep the vocals loud with a phase-locked chorus',
            'keep it simple and set the delay to fixed',
        ])('reads nothing in the hyphen compound of "%s"', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.unresolved).toEqual([]);
            expect(read.protectedTrackIds).toEqual([]);
            expect(read.protectedControls).toEqual([]);
        });

        it('protects exactly Bass and refuses nothing in "keep Bass locked and set the Keys to -3 dB"', () => {
            const read = readExplicitProtections('keep Bass locked and set the Keys to -3 dB', context);

            expect(read.protectedTrackIds).toEqual([bass.id]);
            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.unresolved).toEqual([]);
        });

        describe('fail-safe readings of an unlisted instruction verb (follow-up)', () => {
            it.each([
                'keep Bass locked and loop the Keys',
                'keep Bass locked and record the Keys',
                'keep Bass locked and play the Keys',
                'keep Bass locked and save the Keys',
                'keep Bass locked and use the Keys',
                'keep Bass locked and print the Keys',
                'keep Bass locked and freeze the Keys',
                'keep Bass locked and have the Keys louder',
                'keep Bass locked and restore the Keys',
            ])('refuses the held clause and protects nothing in "%s"', (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds).toEqual([]);
                expect(read.unreadHeldClauses).toEqual(['keep Bass locked']);
                expect(read.unresolved).toEqual([]);
            });

            it.each([
                ['keep the vocals clean and have the drums fixed', 'keep the vocals clean and have the drums fixed'],
                ['keep it simple and set the delay to fixed', 'keep it simple and set the delay to fixed'],
            ])('refuses "%s" once its causative verb names a project track', (prompt, clause) => {
                const project = { ...context, tracks: [...context.tracks, createTrack('track-delay', 'Delay')] };
                const read = readExplicitProtections(prompt, project);

                expect(read.unreadHeldClauses).toEqual([clause]);
                expect(read.unresolved).toEqual([]);
            });

            // Fail-safe: the member "the energy" holds a content word and reads nothing beside a member that reads,
            // so the held closer is unread. It protected the Drums and refused nothing before.
            it('refuses "keep the energy and return the drums as they were" as a fail-safe', () => {
                const read = readExplicitProtections('keep the energy and return the drums as they were', context);

                expect(read.unreadHeldClauses).toEqual(['keep the energy and return the drums as they were']);
                expect(read.unresolved).toEqual([]);
            });

            // The withheld closer is reported from its verb whatever exemption the word would otherwise meet: here
            // `return` opens an instruction after the member that reads nothing, which would exempt the word.
            it.each([
                'keep the energy and return the drums locked',
                'keep the energy and return Drums locked',
                'keep the loud vibe and return Keys safe',
                'keep the energy and return the Keys as it was',
                'keep the energy and return the vocals as they were',
                'keep the energy and return Vocals and Drums as they were',
            ])('refuses "%s" through the withheld closer', (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.unresolved).toEqual([]);
            });
        });

        it.each(['keep the drums and return track locked'])(
            'protects every named track and refuses nothing in the noun-led "%s"',
            (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds).toEqual([drums.id]);
                expect(read.unreadHeldClauses).toEqual([]);
                expect(read.unresolved).toEqual([]);
            }
        );

        // Follow-up: "bus" is a role family word, so a verb-shaped noun before it names a protection object and
        // no exemption silences the held word. It protected the Drums and refused nothing before; refusing is the
        // accepted fail-safe.
        it('refuses the held clause in "keep the drums and return bus locked", a family word after the verb', () => {
            const read = readExplicitProtections('keep the drums and return bus locked', context);

            expect(read.unreadHeldClauses).toEqual(['keep the drums and return bus locked']);
            expect(read.unresolved).toEqual([]);
        });

        it.each([
            'keep the energy and change the drums back to as it was',
            'keep the vibe and undo the vocals edit, as they were',
            'keep the vibe and swap the drums back as they were',
            'keep the energy and restore the drums as they were',
            'keep the energy and put the drums back as they were',
        ])('refuses nothing and protects nothing in the instruction "%s"', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.unresolved).toEqual([]);
            expect(read.protectedTrackIds).toEqual([]);
        });

        it.each([
            ['keep the drums and loop alone', [drums.id]],
            ['leave the drums, loop alone', [drums.id]],
            ['keep the drums and loop unchanged', [drums.id]],
            ['keep the drums and loop intact', [drums.id]],
            ['leave the drums and record alone', [drums.id]],
            ['keep the drums, bass and record unchanged', [drums.id, bass.id]],
            ['keep the vocals and return alone', [vocals.id]],
            ['keep the drums, return and bass alone', [drums.id, bass.id]],
            ['keep drums and record as they are', [drums.id]],
            ['leave the bass and play alone', [bass.id]],
            ['leave the drums and save intact', [drums.id]],
        ])(
            'keeps an instruction verb a closer, a joiner or punctuation follows a member of "%s"',
            (prompt, protectedIds) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
                expect(read.unresolved).toEqual([]);
            }
        );

        it.each([
            'keep the drums and return locked',
            'keep the vocals, drums and record locked',
            'keep the drums and loop locked',
            'keep the drums and cut locked',
            'keep the drums and set locked',
            // Fail-safe: "loop" holds a content word and reads nothing beside members that read. It protected the
            // Drums and Bass and refused nothing before.
            'keep the drums, loop and bass locked',
        ])('refuses "%s" through unreadHeldClauses rather than dropping a named track silently', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([prompt]);
            expect(read.unresolved).toEqual([]);
        });

        it.each([
            ['keep the drums and loop tracks unchanged', [drums.id]],
            ['keep the drums and return bus unchanged', [drums.id]],
            ['keep the drums and return effects unchanged', [drums.id]],
            ['keep the vocals and record tracks alone', [vocals.id]],
            ['leave the vocals and record bus alone', [vocals.id]],
            ['keep the drums and change the bass alone', [drums.id]],
            ['keep the drums and loop alone', [drums.id]],
            ['keep the drums, bass and record unchanged', [drums.id, bass.id]],
            ['leave the drums and save intact', [drums.id]],
        ])('protects what origin/main protects in the non-held "%s"', (prompt, protectedIds) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.unresolved).toEqual([]);
        });

        // Each verb of the backstop-only list opens an instruction that takes its own object, so the held word that
        // follows belongs to that instruction and reads nothing; without the verb in the list the word refuses.
        it.each([
            'keep going and play the click locked',
            'keep going and save the click locked',
            'keep going and loop the click locked',
            'keep going and freeze the click locked',
        ])('reads the held word of the instruction "%s" as that instruction\u2019s own', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.protectedTrackIds).toEqual([]);
            expect(read.unresolved).toEqual([]);
        });

        it.each([
            'keep going until the groove get locked',
            'keep going until the groove gets locked',
            'keep going until the groove got locked',
            'keep going until the sound look fixed',
            'keep going until the sound looks fixed',
        ])('reads the held word after the linking verb of "%s" as a description', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.protectedTrackIds).toEqual([]);
        });

        it.each([
            ['keep either of those locked tonight', ['keep either of those locked']],
            ['keep neither of those locked tonight', ['keep neither of those locked']],
        ])('refuses a quantifier object whose word is held in "%s"', (prompt, clauses) => {
            expect(readExplicitProtections(prompt, context).unreadHeldClauses).toEqual(clauses);
        });

        it.each(['please', 'thanks', 'now', 'too', 'again'])(
            'refuses a held word that a closing "%s" follows rather than a noun',
            (closing) => {
                const read = readExplicitProtections(`keep a locked ${closing}`, context);

                expect(read.unreadHeldClauses).toEqual(['keep a locked']);
            }
        );

        it('reads a held word after "without" as attributive when a noun follows', () => {
            const read = readExplicitProtections('keep the kick punchy without fixed attack', context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.protectedTrackIds).toEqual([]);
        });

        it.each(['my', 'our', 'your'])(
            'refuses a held word after the possessive "%s", which makes none attributive',
            (word) => {
                const read = readExplicitProtections(`keep Keys with ${word} fixed attack`, context);

                expect(read.unreadHeldClauses).toEqual([`keep Keys with ${word} fixed`]);
            }
        );

        it.each(['keep it loud and trimming the energy locked', 'keep it loud and trimmed the energy locked'])(
            'refuses a held word after a trim form, which may name a control and so opens no instruction, in "%s"',
            (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([prompt]);
            }
        );

        it('refuses one clause once when the same held clause stands in two sentences', () => {
            const read = readExplicitProtections('keep the loud Keys locked. keep the loud Keys locked', context);

            expect(read.unreadHeldClauses).toEqual(['keep the loud Keys locked']);
        });

        it('keeps a full stop between a lead and its stay clause as a sentence end', () => {
            const read = readExplicitProtections('lower Guitar. But then Bass stay locked', context);

            expect(read.unreadHeldClauses).toEqual([]);
            expect(read.protectedTrackIds).toEqual([bass.id]);
        });

        it.each([
            'keep Lead locked',
            'keep the Glue locked',
            'keep the Glue device locked',
            'keep Bass and Glue locked',
            'keep Bass and Lead locked',
            'keep Bass and the Glue locked',
        ])('refuses "%s", whose member names a clip or device and no track', (prompt) => {
            const read = readExplicitProtections(prompt, context);

            expect(read.unreadHeldClauses).toEqual([prompt]);
        });

        describe('a held closer is read only when no member that names a track reads nothing', () => {
            it.each([
                ['keep the loud Vocals and Drums locked', ['keep the loud Vocals and Drums locked']],
                ['keep Vocals at -3 dB and Drums locked', ['keep Vocals at -3 dB and Drums locked']],
                ['keep Vocals in the chorus and Bass locked', ['keep Vocals in the chorus and Bass locked']],
                // A stay clause is quoted from its subject: the start of the request, or after the last hard boundary.
                [
                    'make the guitar quieter while the vocals and drums stay locked',
                    ['make the guitar quieter while the vocals and drums stay locked'],
                ],
                ['raise Drums with Vocals staying locked', ['raise Drums with Vocals staying locked']],
                ['raise Drums, Vocals staying locked', ['raise Drums, Vocals staying locked']],
                ['raise Drums, Vocals remaining locked', ['raise Drums, Vocals remaining locked']],
                ['boost Bass with the vocals staying locked', ['boost Bass with the vocals staying locked']],
                ['make the loud Vocals and Bass stay locked', ['make the loud Vocals and Bass stay locked']],
                ['set the loud Vocals and Bass to stay locked', ['set the loud Vocals and Bass to stay locked']],
                [
                    'lower the Guitars and make the loud Vocals and Bass stay locked',
                    ['lower the Guitars and make the loud Vocals and Bass stay locked'],
                ],
                [
                    'lower the Guitars 3 dB, make the loud Vocals and Bass stay locked',
                    ['lower the Guitars 3 dB, make the loud Vocals and Bass stay locked'],
                ],
                [
                    'lower the Guitars. Make the loud Vocals and the Bass stay locked',
                    ['Make the loud Vocals and the Bass stay locked'],
                ],
                // A colon and a line break end a sentence for the quote start as a full stop does.
                ['Note: make the loud Vocals and Bass stay locked', ['make the loud Vocals and Bass stay locked']],
                ['Note; make the loud Vocals and Bass stay locked', ['make the loud Vocals and Bass stay locked']],
                ['Note\nmake the loud Vocals and Bass stay locked', ['make the loud Vocals and Bass stay locked']],
                ['Note:\nmake the loud Vocals and Bass stay locked', ['make the loud Vocals and Bass stay locked']],
                [
                    'lower the Guitars, then make Vocals at 3 dB and Bass stay frozen',
                    ['lower the Guitars, then make Vocals at 3 dB and Bass stay frozen'],
                ],
                ['keep Drums, then also Vocals locked', ['keep Drums, then also Vocals locked']],
                ['keep Drums, then maybe Vocals locked', ['keep Drums, then maybe Vocals locked']],
                ['keep Drums, then the loud Vocals as it was', ['keep Drums, then the loud Vocals as it was']],
                ['keep Drums, then Vocals at -3 dB as it was', ['keep Drums, then Vocals at -3 dB as it was']],
                ['keep Drums, then Vocals at -3 dB locked', ['keep Drums, then Vocals at -3 dB locked']],
                ['keep Drums then the loud Bass locked', ['keep Drums then the loud Bass locked']],
                ['keep Vocals alone and have Drums locked', ['keep Vocals alone and have Drums locked']],
                ['keep Vocals alone and make Drums locked', ['keep Vocals alone and make Drums locked']],
                ['keep Vocals alone and set Drums locked', ['keep Vocals alone and set Drums locked']],
                ['keep Vocals alone and let Drums be locked', ['keep Vocals alone and let Drums be locked']],
                ['keep Vocals alone and get Drums locked', ['keep Vocals alone and get Drums locked']],
                // These refuse through their own forms; the withheld-closer rows above pin the one branch that decides
                // a word an exemption would otherwise silence.
                ['keep the loud Vocals and reset Drums locked', ['keep the loud Vocals and reset Drums locked']],
                ['keep the loud Vocals and play Drums locked', ['keep the loud Vocals and play Drums locked']],
                ['keep Vocals at -3 dB and save Drums locked', ['keep Vocals at -3 dB and save Drums locked']],
                ['keep Vocals and Drums be locked', ['keep Vocals and Drums be locked']],
                ['keep Vocals and Drums sound locked', ['keep Vocals and Drums sound locked']],
                // A pronoun or quantifier member is judged from its own list joiner.
                [
                    'keep Vocals and Drums and these locked during the chorus',
                    ['keep Vocals and Drums and these locked'],
                ],
                ['keep Vocals and Drums and those locked tonight', ['keep Vocals and Drums and those locked']],
                ['keep Drums and each of these locked during the chorus', ['keep Drums and each of these locked']],
                // A determiner right after a named member floats on it and opens no noun phrase.
                [
                    'turn Vocals down 3 dB and keep Drums and Bass each locked during the chorus',
                    ['keep Drums and Bass each locked'],
                ],
                [
                    'turn Vocals down 3 dB and keep Drums and Bass each locked tonight',
                    ['keep Drums and Bass each locked'],
                ],
                [
                    'turn Vocals down 3 dB and keep Drums and Bass each as they were during the chorus',
                    ['keep Drums and Bass each as they were'],
                ],
                [
                    'turn Vocals down 3 dB and keep Drums, Bass and Keys each locked during the chorus',
                    ['keep Drums, Bass and Keys each locked'],
                ],
                [
                    'turn Vocals down 3 dB and keep the Drums and the Bass each locked during the chorus',
                    ['keep the Drums and the Bass each locked'],
                ],
                ['keep Drums each locked tonight', ['keep Drums each locked']],
                // The determiner floats on a member that names a track even after its kind noun, control or figure.
                [
                    'keep the Keys track and the Drums track each locked tonight',
                    ['keep the Keys track and the Drums track each locked'],
                ],
                ['keep Keys and Drums track each safe during the chorus', ['keep Keys and Drums track each safe']],
                [
                    'keep Keys, Bass and Drums track each safe since the intro',
                    ['keep Keys, Bass and Drums track each safe'],
                ],
                ['keep Keys and Drums channel each locked tonight', ['keep Keys and Drums channel each locked']],
                ['keep Keys and Drums at -3 dB each locked tonight', ['keep Keys and Drums at -3 dB each locked']],
                ['keep the Keys and Bass faders each locked tonight', ['keep the Keys and Bass faders each locked']],
                // An ellipsis ends no sentence, so its held word keeps the verb before it.
                ['keep Drums and Bass... locked', ['keep Drums and Bass... locked']],
                ['keep Drums and Bass ... locked', ['keep Drums and Bass ... locked']],
                [
                    'keep Bass alone and Drums and all of those locked tonight',
                    ['keep Bass alone and Drums and all of those locked'],
                ],
                [
                    'keep Vocals and Drums, and these frozen during the chorus',
                    ['keep Vocals and Drums, and these frozen'],
                ],
                // A causative's object may be any phrase naming a project object.
                [
                    'keep Bass alone and make Vocals and Drums be locked',
                    ['keep Bass alone and make Vocals and Drums be locked'],
                ],
                [
                    'keep Bass alone and let Vocals and Drums be locked',
                    ['keep Bass alone and let Vocals and Drums be locked'],
                ],
                ['keep Bass alone and make my Drums be locked', ['keep Bass alone and make my Drums be locked']],
                [
                    'keep Bass alone and make the loud Drums be locked',
                    ['keep Bass alone and make the loud Drums be locked'],
                ],
                [
                    'keep Bass alone and make Vocals and Drums to be locked',
                    ['keep Bass alone and make Vocals and Drums to be locked'],
                ],
                [
                    'keep Bass alone and have Drums and Keys be fixed',
                    ['keep Bass alone and have Drums and Keys be fixed'],
                ],
                [
                    'keep Bass alone, have Vocals and Drums be locked',
                    ['keep Bass alone, have Vocals and Drums be locked'],
                ],
                [
                    'keep Bass alone and make Vocals and Drums sound locked',
                    ['keep Bass alone and make Vocals and Drums sound locked'],
                ],
                // A comma in a protection list separates members, so it does not end the object of the verb.
                ['keep Bass and Keys be locked', ['keep Bass and Keys be locked']],
                ['keep Bass, Keys be locked', ['keep Bass, Keys be locked']],
                ['keep Bass, Keys be locked tonight', ['keep Bass, Keys be locked']],
                ['keep Bass, Keys be locked with the vocals', ['keep Bass, Keys be locked']],
                ['keep my Bass, each Keys be locked with the vocals', ['keep my Bass, each Keys be locked']],
                ['preserve my Vocals, Keys be fixed during the chorus', ['preserve my Vocals, Keys be fixed']],
            ])('refuses "%s" through unreadHeldClauses', (prompt, clauses) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual(clauses);
            });

            // When the protection names an object, only an article or possessive right before the held word makes it
            // attributive: a quantifier, a demonstrative or a bare `with` before it never does, so no earlier member
            // that names a track is exempted silently by a trailing word.
            it.each([
                ['keep Keys with each locked tonight', ['keep Keys with each locked']],
                ['keep Keys with these frozen tonight', ['keep Keys with these frozen']],
                ['keep Keys using those locked tonight', ['keep Keys using those locked']],
                ['keep Keys without any locked tonight', ['keep Keys without any locked']],
                [
                    'make the mix warmer, keep Keys and Bass with each locked tonight',
                    ['keep Keys and Bass with each locked'],
                ],
                ['keep Keys and the rest each locked tonight', ['keep Keys and the rest each locked']],
                ['keep Keys and Ghost each locked tonight', ['keep Keys and Ghost each locked']],
                ['keep Keys and track 2 each locked tonight', ['keep Keys and track 2 each locked']],
                ['keep Keys and the FX return each locked tonight', ['keep Keys and the FX return each locked']],
                ['keep Keys and all tracks each locked tonight', ['keep Keys and all tracks each locked']],
                ['keep Keys, the rest each locked tonight', ['keep Keys, the rest each locked']],
                [
                    'keep Keys, Bass and the rest each locked during the chorus',
                    ['keep Keys, Bass and the rest each locked'],
                ],
            ])('refuses the held word after a non-article determiner in "%s"', (prompt, clauses) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds).toEqual([]);
                expect(read.unreadHeldClauses).toEqual(clauses);
                expect(read.unresolved).toEqual([]);
            });

            // An article keeps the held word attributive only where it opens the first noun phrase after the verb, or
            // `with`, `using` or `without` stands right before it. Any other stretch before the article holds a member
            // (a pronoun, a selection phrase, an unresolved word, a name) that reads nothing, so the word refuses.
            it.each([
                ['keep this track at the fixed level', keysSelected, ['keep this track at the fixed']],
                ['keep it in a locked state', keysSelected, ['keep it in a locked']],
                ['keep the selected track the locked way', keysSelected, ['keep the selected track the locked']],
                ['keep it at the fixed level and raise Bass', keysSelected, ['keep it at the fixed']],
                ['keep Keys and Ghost at the fixed level', context, ['keep Keys and Ghost at the fixed']],
                ['keep Keys and Ghost the safe way tonight', context, ['keep Keys and Ghost the safe']],
                [
                    'keep Keys and the overall level the locked way',
                    context,
                    ['keep Keys and the overall level the locked'],
                ],
                ['keep Keys and these at the fixed level', context, ['keep Keys and these at the fixed']],
                ['keep Keys and it at the fixed level', context, ['keep Keys and it at the fixed']],
                [
                    'keep Keys and the first track at the fixed level',
                    context,
                    ['keep Keys and the first track at the fixed'],
                ],
                ['keep Keys at the fixed level', context, ['keep Keys at the fixed']],
                ['keep Keys the locked way', context, ['keep Keys the locked']],
            ])(
                'refuses the held word after a stretch that opens no noun phrase in "%s"',
                (prompt, project, clauses) => {
                    const read = readExplicitProtections(prompt, project);

                    expect(read.protectedTrackIds).toEqual([]);
                    expect(read.unreadHeldClauses).toEqual(clauses);
                }
            );

            // A member that reads nothing but holds a content word (a quantifier, pronoun, category or description,
            // not only a name) beside a member that reads leaves the held closer unread, as it does in last position.
            it.each([
                ['keep all tracks and Bass locked', ['keep all tracks and Bass locked']],
                ['keep everything else and Bass locked', ['keep everything else and Bass locked']],
                ['keep the rest and Bass locked', ['keep the rest and Bass locked']],
                ['keep these and Bass locked', ['keep these and Bass locked']],
                ['keep the audio tracks and Bass locked', ['keep the audio tracks and Bass locked']],
                ['keep the mix and Bass locked', ['keep the mix and Bass locked']],
                ['keep all tracks and Bass frozen', ['keep all tracks and Bass frozen']],
                ['lower Keys, the rest and Bass stay locked', ['lower Keys, the rest and Bass stay locked']],
                ['Keys, everything else and Bass stay locked', ['Keys, everything else and Bass stay locked']],
            ])('refuses "%s" because a member holding a content word reads nothing', (prompt, clauses) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual(clauses);
                expect(read.unresolved).toEqual([]);
            });

            // A non-held closer ("alone", "unchanged") is consumed as before, whatever the members read.
            it.each([
                ['keep all tracks and Bass alone', [bass.id]],
                ['keep all tracks and Bass unchanged', [bass.id]],
            ])('reads the non-held "%s" as it did before the content-word rule', (prompt, protectedIds) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds).toEqual(protectedIds);
                expect(read.unreadHeldClauses).toEqual([]);
                expect(read.unresolved).toEqual([]);
            });

            // "the Vocals warm" names a track and reads nothing, so it refused before the content-word rule too.
            // Fail-safe: "it punchy" holds a content word and reads nothing; "keep it punchy and Bass locked"
            // protected Bass and refused nothing before.
            it.each([
                ['keep the Vocals warm and Drums locked', [drums.id]],
                ['keep it punchy and Bass locked', [bass.id]],
            ])('refuses "%s" through unreadHeldClauses', (prompt, protectedIds) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds).toEqual(protectedIds);
                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.unresolved).toEqual([]);
            });

            // Chained `then` stay lists now protect all named members when no instruction, action, or closer precedes `then`.
            it.each(['Keys then Bass stay locked', 'Keys, then Bass remain frozen'])(
                'protects all members of "%s"',
                (prompt) => {
                    const read = readExplicitProtections(prompt, context);

                    expect(read.protectedTrackIds.toSorted()).toEqual([bass.id, keys.id].toSorted());
                    expect(read.unreadHeldClauses).toEqual([]);
                    expect(read.unresolved).toEqual([]);
                }
            );

            // A `then` stay list after a clause cut (`but`, `while`) or a `let` opener keeps all named members.
            it.each([
                ['lower Guitar 2 dB but Keys then Bass stay locked', [bass.id, keys.id]],
                ['lower Guitar 2 dB while Keys then Bass stay locked', [bass.id, keys.id]],
                ['lower Guitar 2 dB and let Keys then Bass stay locked', [bass.id, keys.id]],
                ['lower Guitar 2 dB but Keys and Drums then Bass stay locked', [bass.id, drums.id, keys.id]],
                ['raise Drums while Keys then Bass and Vocals stay frozen', [bass.id, keys.id, vocals.id]],
            ])('protects all members of "%s"', (prompt, protectedIds) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
                expect(read.unresolved).toEqual([]);
            });

            // An instruction exempts its stay clause only when its lead shows no list start: the slot reader skips a
            // member after `then` or a causative verb, which leaves a named track unread.
            it.each([
                [
                    'raise Guitar and make Keys then Bass stay locked',
                    'raise Guitar and make Keys then Bass stay locked',
                ],
                ['lower Guitar 2 dB - Keys then Bass stay locked', 'lower Guitar 2 dB - Keys then Bass stay locked'],
                // The quote ends at the held word, before the closing bracket.
                ['lower Guitar 2 dB (Keys then Bass stay locked)', 'lower Guitar 2 dB (Keys then Bass stay locked'],
                [
                    'raise Drums but the guitars then Keys remain as they were',
                    'raise Drums but the guitars then Keys remain as they were',
                ],
            ])('refuses "%s" because its instruction lead shows a list start', (prompt, clause) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([clause]);
                expect(read.unresolved).toEqual([]);
            });

            it.each(['Keys, THEN Bass stay locked', 'Keys, Then Bass stay locked'])(
                'protects all members of "%s" regardless of then casing',
                (prompt) => {
                    const read = readExplicitProtections(prompt, context);

                    expect(read.protectedTrackIds.toSorted()).toEqual([bass.id, keys.id].toSorted());
                    expect(read.unreadHeldClauses).toEqual([]);
                    expect(read.unresolved).toEqual([]);
                }
            );

            // The slot reader also starts a stay slot's subject list after a `then` cut following an instruction or
            // blank/quoted stretch, and after `with` or `together with`; the stretch it skipped names a track no slot
            // read, so the closer refuses.
            it.each([
                'lower Guitar 2 dB and Keys, AND THEN Bass stay locked',
                'Keys together with Bass stay locked',
                'Keys and Pads with Bass stay locked',
                'lower Guitar 2 dB and Keys along with Bass stay locked',
                'raise Guitar and Keys along with Bass stay locked',
                '"Keys" then Bass stay locked',
                'Keys... then Bass stay locked',
                'Keys with Bass stay locked',
                // Fail-safe: an instruction's own object is no exemption, so the ordinary request is refused.
                'lower Guitar 2 dB then Bass stays locked',
            ])('refuses "%s" because its subject reading skipped a named track', (prompt) => {
                const pads = createTrack('track-pads', 'Pads');
                const project = { ...context, tracks: [...context.tracks, pads] };

                const read = readExplicitProtections(prompt, project);

                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.unresolved).toEqual([]);
            });

            // Fail-safe: the causative word in the lead makes the whole list the stay verb's subject, so the clause is
            // refused though its only named track is read. An ordinary request refused is the accepted fail-safe.
            it('refuses "make the guitar quieter and Bass stays locked" as a documented over-refusal', () => {
                const read = readExplicitProtections('make the guitar quieter and Bass stays locked', context);

                expect(read.unreadHeldClauses).toEqual(['make the guitar quieter and Bass stays locked']);
            });

            // The musician reads the track a stay clause names, never only "stays frozen".
            it('quotes the stay clause of "brighten Keys, Bass stays frozen" from its subject', () => {
                const read = readExplicitProtections('brighten Keys, Bass stays frozen', context);

                expect(read.unreadHeldClauses).toEqual(['brighten Keys, Bass stays frozen']);
            });

            it.each([
                ['lower Vocals 3 dB and Bass stays locked', [bass.id]],
                // The comma is a member separator, so the Guitar is read as a member beside Bass, as it was.
                ['lower the Guitar, Bass stays locked', [bass.id, guitar.id]],
                ['keep Keys and Bass locked', [keys.id, bass.id]],
                ['Keys and Bass stay locked', [keys.id, bass.id]],
                ['turn Vocals down 2 dB and turn Drums down 2 dB, the Bass stays frozen', [bass.id]],
                ['keep Drums locked then Bass stays locked', [drums.id, bass.id]],
                ['lower Guitar 2 dB and Keys and Bass stay locked', [keys.id, bass.id]],
            ])('keeps protecting "%s" beside the mid-list rule', (prompt, protectedIds) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
            });

            // A headless stay slot's lead runs from the start of the earliest piece reachable behind it (across `then`,
            // `but`, `so` and `because` cuts and blank pieces, never a hard boundary) to its first member that reads
            // something. An instruction verb or causative between an earlier named member and the slot leaves that member
            // out of the subject list, so the lead's uncovered text refuses unless it is an ordinary instruction.
            it.each([
                'Bass and lower Keys stay locked',
                'Bass and raise Keys stay locked',
                'Bass, lower Keys stay locked',
                'Bass and make Keys stay locked',
                'Bass then make Keys stay locked',
                'Bass but lower Keys stay locked',
                'Bass, Guitar and raise Keys stay locked',
                'Bass fader and raise Keys stay locked',
                'Bass alone and raise Keys stay locked',
                'keep Bass and lower Keys and Guitar stay locked',
            ])('refuses "%s", whose lead names a member the stay slot left out', (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.unresolved).toEqual([]);
            });

            // A `then` or causative word before the last instruction verb stays in the lead, with no stretch skipped
            // by the slot itself, so only the ordinary-instruction test decides these: the lead is no ordinary
            // instruction, and the Keys it leaves out of the subject list would be dropped silently otherwise.
            it.each([
                'lower Guitar then raise Keys and Bass stays locked',
                'lower Guitar then raise Keys, Bass stays locked',
                'lower Guitar 2 dB then raise Keys 1 dB and Bass stays locked',
                'lower Guitar and make Keys and Bass stay locked',
                'lower Guitar and set Keys and Bass to stay locked',
                'lower Guitar and make Keys, Bass stays locked',
                'lower Guitar and make Keys louder but Bass stays locked',
            ])('refuses "%s", whose lead holds a then or causative word the slot did not skip', (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.unresolved).toEqual([]);
            });

            // A slot whose every member fell away (the one member read as an action) has no reading, so its held closer
            // would count as read by default; a member range that names an object refuses it instead.
            it.each([
                'mute Keys stays locked',
                'solo Keys stays locked',
                'pan Keys stays locked',
                'the pan Keys stays locked',
            ])('refuses "%s", whose only member fell away as an action', (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds).toEqual([]);
                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.unresolved).toEqual([]);
            });

            // The withholding is held-only: the non-held twin keeps protecting the control it reads, as it always did.
            it('leaves the non-held "mute Keys stays unchanged" as it was read', () => {
                const read = readExplicitProtections('mute Keys stays unchanged', context);

                expect(read.protectedTrackIds).toEqual([]);
                expect(read.protectedControls).toEqual([{ trackId: keys.id, actionTypes: ['muteTrack'] }]);
                expect(read.unreadHeldClauses).toEqual([]);
            });

            // Known parity hole, unchanged: the slot starts after `lower`, so Keys is read as a protection member.
            it('leaves "lower Keys stays locked" protecting Keys as it was read', () => {
                const read = readExplicitProtections('lower Keys stays locked', context);

                expect(read.protectedTrackIds).toEqual([keys.id]);
                expect(read.unreadHeldClauses).toEqual([]);
            });

            // A member that opens with a causative or states an action itself is no instruction's object, however many
            // courtesy words the stripped text hides it behind, so the member the slot reader dropped is refused.
            it.each([
                'raise Guitar and please make sure Keys and Bass stay locked',
                'raise Guitar and please make Keys and Bass stay locked',
                'raise Guitar and please make sure Bass and Keys stay locked',
                'raise Guitar and please make sure Vocals and Keys stay locked',
            ])('refuses "%s", whose member after a causative is no instruction object', (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.unresolved).toEqual([]);
            });

            it('leaves the non-held "raise Guitar and please make sure Keys and Bass stay unchanged" as it was read', () => {
                const read = readExplicitProtections(
                    'raise Guitar and please make sure Keys and Bass stay unchanged',
                    context
                );

                expect(read.unreadHeldClauses).toEqual([]);
            });

            it('protects both Keys and Bass in "Keys then Bass stay unchanged"', () => {
                const read = readExplicitProtections('Keys then Bass stay unchanged', context);

                expect(read.protectedTrackIds.toSorted()).toEqual([bass.id, keys.id].toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
            });

            it('protects both Keys and Bass in "lower Guitar 2 dB but Keys then Bass stay unchanged"', () => {
                const read = readExplicitProtections('lower Guitar 2 dB but Keys then Bass stay unchanged', context);

                expect(read.protectedTrackIds.toSorted()).toEqual([bass.id, keys.id].toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
            });

            it('refuses a floating determiner after a kind noun beside a request naming another track', () => {
                const pads = createTrack('track-pads', 'Pads');
                const project = { ...context, tracks: [...context.tracks, pads] };

                const read = readExplicitProtections(
                    'raise Pads 3 dB, keep the Keys track and the Drums track each locked during the chorus',
                    project
                );

                expect(read.unreadHeldClauses).toEqual(['keep the Keys track and the Drums track each locked']);
            });

            it.each([
                ['keep the loud Vocals and Drums unchanged', [drums.id]],
                ['raise Drums while Vocals and Bass stay unchanged', [bass.id, vocals.id]],
                ['keep Drums, then Vocals unchanged', [drums.id, vocals.id]],
            ])('leaves the non-held twin "%s" as it was', (prompt, protectedIds) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
            });

            it.each([
                ['keep Vocals and Drums locked', [vocals.id, drums.id]],
                ['keep Drums unchanged and Bass locked', [drums.id, bass.id]],
                ['lower the guitars but keep the vocals as it was', [vocals.id]],
                ['lower Vocals 3 dB and Bass stays locked', [bass.id]],
                ['raise Drums while Vocals and Bass stay locked', [vocals.id, bass.id]],
                ['keep Bass, Keys stay locked', [bass.id, keys.id]],
            ])('still protects "%s" without refusing', (prompt, protectedIds) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
            });

            it.each([
                'set the delay to fixed',
                'keep the kick punchy with fixed attack',
                'keep the Bass punchy with fixed attack',
                'keep the vocals loud with a fixed limiter',
                'the Bass is locked',
            ])('still reads nothing in "%s"', (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([]);
                expect(read.protectedTrackIds).toEqual([]);
            });

            it('still refuses "keep these locked during the mixdown" through its own clause', () => {
                const read = readExplicitProtections('keep these locked during the mixdown', context);

                expect(read.unreadHeldClauses).toEqual(['keep these locked']);
            });

            it('still protects every named track of "keep Vocals and Drums and Keys and these locked"', () => {
                const read = readExplicitProtections('keep Vocals and Drums and Keys and these locked', context);

                expect(read.protectedTrackIds.toSorted()).toEqual([drums.id, keys.id, vocals.id].toSorted());
            });

            it.each([
                ['this track then Bass stay locked', drumsSelected, [bass.id, drums.id], []],
                ['the selected track then Bass stays locked', drumsSelected, [bass.id, drums.id], []],
                ['Keys then then Bass stay locked', context, [bass.id, keys.id], []],
                ['Keys then, then Bass stay locked', context, [bass.id, keys.id], []],
                ['the first track then Bass stay locked', context, [bass.id], ['first track']],
                ['track 2 then Bass stay locked', context, [bass.id], ['track 2']],
            ])(
                'reads all members of the then stay list in "%s"',
                (prompt, project, protectedIds, expectedUnresolved) => {
                    const read = readExplicitProtections(prompt, project);

                    expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                    expect(read.unreadHeldClauses).toEqual([]);
                    expect(read.unresolved).toEqual(expectedUnresolved);
                }
            );

            // The skipped stretch withholds the held closer when it holds any content word outside a clause an earlier
            // slot read, and it reaches back across every blank piece a cut left before the `then`. Refusing an
            // instruction word in a skipped stretch is the accepted fail-safe.
            it.each([
                ['this track together with Bass stay locked', drumsSelected],
                ['the first track together with Bass stay locked', context],
                ['Keys but then Bass stay locked', context],
                ['Keys, so then Bass stay locked', context],
                ['Keys because then Bass stay locked', context],
                ['Drums then Keys but then Bass stay locked', context],
                ['Keys and Drums, but then Bass stay locked', context],
                ['Drums, but then Keys, Bass stay locked', context],
            ])('refuses "%s" whose skipped stretch holds an unread word', (prompt, project) => {
                const read = readExplicitProtections(prompt, project);

                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.unresolved).toEqual([]);
            });

            it.each([
                ['keep Drums locked then Bass stays locked', [drums.id, bass.id]],
                ['lower Vocals 3 dB and Bass stays locked', [bass.id]],
            ])('keeps protecting "%s" beside the skipped-stretch rule', (prompt, protectedIds) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
            });

            // Fail-safe: the lead's `then make` is an instruction's own words, no exemption, so the request is refused
            // though the causative's list is read whole. It protected Drums, Keys and Bass with nothing refused before.
            it('refuses "keep Drums alone then make Keys and Bass stay locked" as a fail-safe', () => {
                const read = readExplicitProtections('keep Drums alone then make Keys and Bass stay locked', context);

                expect(read.unreadHeldClauses).toEqual(['keep Drums alone then make Keys and Bass stay locked']);
                expect(read.protectedTrackIds.toSorted()).toEqual([drums.id, keys.id, bass.id].toSorted());
                expect(read.unresolved).toEqual([]);
            });

            it.each([
                ['raise it with Bass staying locked', drumsSelected, []],
                ['add reverb then Bass stays locked', context, [bass.id]],
            ])('refuses "%s", whose instruction text is a skipped stretch', (prompt, project, protectedIds) => {
                const read = readExplicitProtections(prompt, project);

                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.protectedTrackIds).toEqual(protectedIds);
                expect(read.unresolved).toEqual([]);
            });

            // The lead stretch reads past an earlier closed protection and an ordinary instruction, never past text an
            // earlier slot did not read, and a slot with a reported skip keeps the skipped-stretch rule alone.
            it.each([
                // The Guitar after `lower` is read as a member beside Bass, as `lower the Guitar, Bass` reads it.
                ['keep Drums locked and lower Guitar and Bass stays locked', [drums.id, bass.id, guitar.id], []],
                ['lower Guitar but Bass stays locked', [bass.id], []],
                ['keep Drums alone, Bass stays locked', [drums.id, bass.id], []],
                ['keep Drums locked and Bass stays locked', [drums.id, bass.id], []],
                ['lower Vocals, Bass stays locked', [bass.id, vocals.id], []],
                ['raise Drums with Vocals staying locked', [], ['raise Drums with Vocals staying locked']],
            ])('reads "%s" through the lead stretch', (prompt, protectedIds, clauses) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                expect(read.unreadHeldClauses).toEqual(clauses);
                expect(read.unresolved).toEqual([]);
            });

            // The unclosed "keep Keys" protects nothing, so its clause exempts nothing from the stretch.
            it('refuses "keep Keys, so then Bass stay locked", whose earlier clause protects nothing', () => {
                const read = readExplicitProtections('keep Keys, so then Bass stay locked', context);

                expect(read.unreadHeldClauses).toEqual(['keep Keys, so then Bass stay locked']);
                expect(read.unresolved).toEqual([]);
            });

            // An earlier closed protection exempts a skipped stretch only up to its closer: the unread tail after a
            // non-held closer ("alone", "unchanged", "as is") is skipped content, so a track named there is refused.
            it.each([
                'keep Drums alone, Keys then Bass stay locked',
                'keep Drums alone and Keys then Bass stay locked',
                'keep Drums unchanged, Keys then Bass stay locked',
                'leave Drums as is, Keys then Bass stay locked',
                'keep Keys unchanged, Vocals and Guitar then Bass stays locked',
                'raise Keys 2 dB, keep Drums alone and Vocals then Bass stay locked',
                "don't touch Drums alone, Keys then Bass stay locked",
                'keep Drums alone, the fader of Keys then Bass stay locked',
            ])('refuses "%s", whose unread tail after a closer names a track', (prompt) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([prompt]);
                expect(read.unresolved).toEqual([]);
            });

            // Fail-safe: an instruction after the closer ("mute Keys") is unread tail, so the request is refused.
            it('refuses "keep Drums alone, mute Keys then Bass stay locked" as a fail-safe', () => {
                const read = readExplicitProtections('keep Drums alone, mute Keys then Bass stay locked', context);

                expect(read.unreadHeldClauses).toEqual(['keep Drums alone, mute Keys then Bass stay locked']);
                expect(read.unresolved).toEqual([]);
            });

            // A carve-out member is exempted, not protected, so it exempts nothing, and a prohibition with no closer
            // exempts only through its last member read: both leave the next stay slot's skipped stretch unread.
            it.each([
                ['leave Drums alone except Guitar, Keys then Bass stay locked', [drums.id, bass.id]],
                ['keep Drums locked except Guitar, Keys then Bass stay locked', [drums.id, bass.id]],
                ['keep Drums alone except Guitar, Vocals then Bass stays locked', [drums.id, bass.id]],
                ['keep Drums alone but not Guitar, Keys then Bass stay locked', [drums.id, bass.id]],
                ["don't touch Drums except Guitar, Keys then Bass stay locked", [drums.id, bass.id]],
                ['without touching Drums except Guitar, Keys then Bass stay locked', [drums.id, bass.id]],
                ['leave Drums alone except Guitar, Strings then Guitar stay locked', [drums.id, guitar.id]],
            ])('refuses "%s", whose skipped stretch follows a carve-out or an unclosed prohibition', (prompt, ids) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.unreadHeldClauses).toEqual([expect.stringMatching(/stays? locked$/)]);
                expect(read.protectedTrackIds.toSorted()).toEqual(ids.toSorted());
                expect(read.unresolved).toEqual([]);
            });

            it('protects Drums, Keys and Bass in "don\'t touch Drums, Keys then Bass stay locked"', () => {
                const read = readExplicitProtections("don't touch Drums, Keys then Bass stay locked", context);

                expect(read.protectedTrackIds.toSorted()).toEqual([bass.id, drums.id, keys.id].toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
                expect(read.unresolved).toEqual([]);
            });

            it('refuses "lower Vocals except Drums, Keys then Bass stay locked" beside the tracks it protects', () => {
                const read = readExplicitProtections('lower Vocals except Drums, Keys then Bass stay locked', context);

                expect(read.unreadHeldClauses).toEqual(['lower Vocals except Drums, Keys then Bass stay locked']);
                expect(read.protectedTrackIds.toSorted()).toEqual([bass.id, drums.id, keys.id].toSorted());
                expect(read.unresolved).toEqual([]);
            });

            it('protects Keys and Bass in "don\'t touch Keys then Bass stays locked"', () => {
                const read = readExplicitProtections("don't touch Keys then Bass stays locked", context);

                expect(read.protectedTrackIds.toSorted()).toEqual([bass.id, keys.id].toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
            });

            it('protects Keys and Bass in "turn Drums down. Keep Keys then Bass stay locked"', () => {
                const read = readExplicitProtections('turn Drums down. Keep Keys then Bass stay locked', context);

                expect(read.protectedTrackIds.toSorted()).toEqual([bass.id, keys.id].toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
            });

            it('keeps protecting both families of "keep the drums locked then the vocals stay locked"', () => {
                const read = readExplicitProtections('keep the drums locked then the vocals stay locked', context);

                expect(read.protectedTrackIds).toEqual([drums.id, vocals.id]);
                expect(read.unreadHeldClauses).toEqual([]);
            });

            it.each([
                ['Keys then Bass stay unchanged', [bass.id, keys.id]],
                ['Keys with Bass stay unchanged', [bass.id]],
            ])('reads "%s" as expected', (prompt, protectedIds) => {
                const read = readExplicitProtections(prompt, context);

                expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                expect(read.unreadHeldClauses).toEqual([]);
            });

            describe('chained stay clauses and let/then stay lists (#8630)', () => {
                it.each([
                    ['Keys stays unchanged and Bass stays unchanged, raise Guitar', [bass.id, keys.id]],
                    // #8549 is out of scope, so Guitar remains protected here while Bass is no longer dropped.
                    ['lower Guitar, Keys stays as is and Bass stays as is', [bass.id, guitar.id, keys.id]],
                    ['lower Guitar 3 dB, Keys stays as is and Bass stays as is', [bass.id, keys.id]],
                    ['Keys stays unchanged, Bass stays as is, Vocals remains untouched', [bass.id, keys.id, vocals.id]],
                    ['Keys stays unchanged and Bass stays locked', [bass.id, keys.id]],
                    ['Keys stays locked and Bass stays unchanged', [bass.id, keys.id]],
                    ['Keys stays locked and Bass stays locked', [bass.id, keys.id]],
                    ['Keys stays unchanged, with Bass unchanged', [bass.id, keys.id]],
                    ['Keys stays unchanged then Bass stays unchanged', [bass.id, keys.id]],
                    ['Keys stays unchanged, mute Bass and Drums stay unchanged', [keys.id]],
                    ['let Keys stay unchanged', [keys.id]],
                    ['let Keys and Bass stay unchanged', [bass.id, keys.id]],
                    ['let Keys and Bass stay locked', [bass.id, keys.id]],
                    ['lower Guitar 2 dB and let Keys and Bass stay unchanged', [bass.id, keys.id]],
                    ['lower Guitar 2 dB, let Keys and Bass stay locked', [bass.id, keys.id]],
                    ['keep Drums unchanged and let Bass stay unchanged', [bass.id, drums.id]],
                    ['keep Drums locked and let Bass stay locked', [bass.id, drums.id]],
                    ['lower Guitar and Let Keys Stay Unchanged', [keys.id]],
                    ['let Keys stay unchanged, Bass remains as is', [bass.id, keys.id]],
                    ['let Keys and Bass stay locked, but the mix stays open', [bass.id, keys.id]],
                    ['let Keys stay locked, while Bass plays', [keys.id]],
                    ['let Keys stay locked, so Guitar can shine', [keys.id]],
                    ['let Keys stay locked, because it works well', [keys.id]],
                    ['let Keys stay locked, but mute Guitar', [keys.id]],
                    ['let Drums alone, then Bass stays unchanged', [bass.id]],
                    ['let Drums with Bass stay unchanged', [bass.id]],
                    ['let Keys stay unchanged and raise Guitar', [keys.id]],
                    ['let Keys stay locked and raise Guitar', [keys.id]],
                    ['let Keys then Bass stay unchanged', [bass.id, keys.id]],
                    ['let Keys stay unchanged then Bass stays unchanged', [bass.id, keys.id]],
                    ['Keys, then Bass remain unchanged', [bass.id, keys.id]],
                    ['Keys, then Bass, then Vocals stay unchanged', [bass.id, keys.id, vocals.id]],
                    ['Keys, then Bass, and Vocals stay unchanged', [bass.id, keys.id, vocals.id]],
                    ['let Keys, then Bass, and Vocals stay unchanged', [bass.id, keys.id, vocals.id]],
                    ['Keys then Bass, or Vocals stay unchanged', [bass.id, keys.id, vocals.id]],
                    ['Keys, then Bass, and Vocals stay locked', [bass.id, keys.id, vocals.id]],
                    ['Keys then Bass stay locked and raise Guitar', [bass.id, keys.id]],
                    ['lower Guitar then Bass stays unchanged', [bass.id]],
                    ['lower Guitar. But then Bass stay locked', [bass.id]],
                    ['mute Guitar then Bass stays unchanged', [bass.id]],
                    ["let's turn Vocals down 3 dB", []],
                    ['let the reverb breathe', []],
                    ['let me turn Vocals down 3 dB and Bass stays unchanged', [bass.id]],
                    ['rename Guitar to Let Keys Stay Unchanged', []],
                    ['let Keys unchanged', []],
                ])('protects the expected tracks in "%s"', (prompt, protectedIds) => {
                    const read = readExplicitProtections(prompt, context);

                    expect(read.protectedTrackIds.toSorted()).toEqual(protectedIds.toSorted());
                    expect(read.unreadHeldClauses).toEqual([]);
                    expect(read.unresolved).toEqual([]);
                });

                it('cuts "let Drums alone, then Bass stays unchanged" at then without merging Drums', () => {
                    const prompt = 'let Drums alone, then Bass stays unchanged';
                    const tail = 'Bass stays unchanged';
                    const read = readExplicitProtections(prompt, context);

                    expect(read.protectedTrackIds).toEqual([bass.id]);
                    expect(read.unreadHeldClauses).toEqual([]);
                    expect(read.unresolved).toEqual([]);
                    expect(read.resolvedTrackClauses.map(({ start, end }) => prompt.slice(start, end).trim())).toEqual([
                        tail,
                    ]);
                });

                it.each([
                    'let the loud Vocals and Bass stay locked',
                    'let Drums with Bass stay locked',
                    'Bass and let Keys stay locked',
                    'keep Vocals alone and let Drums be locked',
                    'lower Guitar 2 dB then Bass stays locked',
                ])('refuses "%s" through unreadHeldClauses', (prompt) => {
                    const read = readExplicitProtections(prompt, context);

                    expect(read.unreadHeldClauses).toEqual([prompt]);
                    expect(read.unresolved).toEqual([]);
                });
            });
        });
    });
});

describe('courtesy words after a protected name', () => {
    const vocal = createTrack('track-vocal', 'Vocal');
    // "the bass" reaches this track through its role, which the real classifier reads from the name.
    const bassDi = createTrack('track-bass-di', 'Bass DI', {
        canonicalRole: getCanonicalTrackRole({
            track: { id: 'track-bass-di', name: 'Bass DI', kind: 'audio', clips: [], devices: [] },
        }),
    });
    const thanks = createTrack('track-thanks', 'Thanks');
    const please = createTrack('track-please', 'Please');
    const band: ProjectContext = { ...context, tracks: [bass, vocal, drums] };
    const bandWithDi: ProjectContext = { ...band, tracks: [bassDi, vocal, drums] };

    it.each([
        'Make it warmer, do not touch the bass please',
        'Make it warmer, do not touch the bass, please',
        'Make it warmer, do not touch the bass thanks',
        'Make it warmer, do not touch the bass, thank you',
        'Make it warmer, do not touch the bass ok',
        'Make it warmer, do not touch the bass okay',
        'Make it warmer, do not touch the bass please thanks',
        "Make it warmer, don't change the bass please",
        'Make it warmer without touching the bass please',
        'keep the bass, please locked',
    ])('protects the bass in "%s"', (prompt) => {
        for (const [project, protectedId] of [
            [band, bass.id],
            [bandWithDi, bassDi.id],
        ] as const) {
            const read = readExplicitProtections(prompt, project);

            expect(read.protectedTrackIds).toEqual([protectedId]);
            expect(read.unresolved).toEqual([]);
            expect(read.unreadHeldClauses).toEqual([]);
        }
    });

    it('protects every member of a list that ends in please', () => {
        const project: ProjectContext = { ...band, tracks: [bass, drums, vocals] };
        const read = readExplicitProtections('do not touch the bass, drums and vocals please', project);

        expect(read.protectedTrackIds.toSorted()).toEqual([bass.id, drums.id, vocals.id].toSorted());
        expect(read.unresolved).toEqual([]);
    });

    it('leaves the track a following instruction changes unprotected', () => {
        const read = readExplicitProtections('do not touch the bass please and lower Vocal 2 dB', band);

        expect(read.protectedTrackIds).toEqual([bass.id]);
        expect(read.unresolved).toEqual([]);
    });

    it('protects a carved-out bass the request asks for politely', () => {
        const read = readExplicitProtections('lower everything except the bass please', band);

        expect(read.protectedTrackIds).toEqual([bass.id]);
        expect(read.unresolved).toEqual([]);
    });

    it.each([
        ['do not touch Thanks', thanks],
        ['do not touch Please', please],
        ['do not touch the bass and Thanks', thanks],
        ['do not touch the bass, Please', please],
    ])('protects a track named like a courtesy word in "%s"', (prompt, named) => {
        const project: ProjectContext = { ...band, tracks: [bass, named, drums] };

        expect(readExplicitProtections(prompt, project).protectedTrackIds).toContain(named.id);
    });

    it.each([
        'please do not touch the bass',
        'keep the bass locked please',
        'do not touch the bass',
        'lower everything except the bass',
    ])('still protects the bass in "%s"', (prompt) => {
        const read = readExplicitProtections(prompt, band);

        expect(read.protectedTrackIds).toEqual([bass.id]);
        expect(read.unreadHeldClauses).toEqual([]);
    });

    it('still refuses a held state it cannot read before please', () => {
        const read = readExplicitProtections('keep the bass locked to the grid please', band);

        expect(read.protectedTrackIds).toEqual([]);
        expect(read.unreadHeldClauses).toEqual(['keep the bass locked']);
    });

    it('protects a quoted name that please follows', () => {
        expect(readExplicitProtections('do not touch "Bass" please', band).protectedTrackIds).toEqual([bass.id]);
    });
});

describe('inertProtectionClauses', () => {
    it.each([
        [
            'turn the Drums down 3 dB; keep the Gain Staging unchanged; leave Bass alone',
            'keep the Gain Staging unchanged',
        ],
        ['turn the Drums down 3 dB and keep it "Warm"; leave Bass alone', 'keep it "Warm"'],
        ['turn the Drums down 3 dB, keep the Kick level punchy', 'keep the Kick level punchy'],
    ])('reads the whole inert clause of "%s"', (prompt, clause) => {
        const start = prompt.indexOf(clause);

        expect(inertProtectionClauses.read(prompt, context)).toEqual([{ start, end: start + clause.length }]);
    });
});

describe('protected name ranges', () => {
    const namesAt = (prompt: string, project: ProjectContext) =>
        readExplicitProtections(prompt, project).protectedNameRanges.map(({ start, end }) => prompt.slice(start, end));
    const kickDrum = createTrack('track-kick', 'BD', {
        canonicalRole: { role: 'kick', source: 'user', evidence: 'BD' },
    });
    const kickAndBass: ProjectContext = { ...context, tracks: [kickDrum, bass] };

    it.each([
        ['do not touch the bass, drums and vocals, make it warmer', ['bass', 'drums', 'vocals']],
        ['🥁 do not touch Bass, make it warmer', ['Bass']],
    ])('covers exactly the protected names of "%s"', (prompt, names) => {
        expect(namesAt(prompt, context)).toEqual(names);
    });

    it.each([
        ['leave the drums alone', kickAndBass],
        ['leave the drums alone except Bass', kickAndBass],
        ['turn Bass down 3 dB; leave Bass untouched otherwise', context],
        ['do not touch the Ghost track', context],
        ['leave the Bass fader alone, brighten its top end', context],
        ['leave Bass alone except the fader', context],
        ['turn it down 3 dB, leave Bass untouched otherwise', context],
    ])('covers no name of "%s"', (prompt, project) => {
        expect(namesAt(prompt, project)).toEqual([]);
    });
});

describe('VCA track explicit protections', () => {
    it('includes the VCA track itself alongside its member tracks when protected', () => {
        const prompt = 'leave Strings alone';
        const result = readExplicitProtections(prompt, context);
        const strict = readExplicitProtections(prompt, context, { requireUniqueTrackOwners: true });

        expect(result.protectedTrackIds).toEqual(expect.arrayContaining(['vca-strings', keys.id, bass.id]));
        expect(result.resolvedTrackClauses).toHaveLength(1);
        expect(strict).toEqual(result);
    });

    it('protects a memberless VCA track by its own track id', () => {
        const emptyVca = createTrack('vca-empty', 'Empty VCA', { kind: 'vca' });
        const project: ProjectContext = { ...context, tracks: [...context.tracks, emptyVca] };
        const prompt = 'leave Empty VCA alone';
        const result = readExplicitProtections(prompt, project);
        const strict = readExplicitProtections(prompt, project, { requireUniqueTrackOwners: true });

        expect(result.protectedTrackIds).toEqual(['vca-empty']);
        expect(result.unresolved).toEqual([]);
        expect(result.resolvedTrackClauses).toHaveLength(1);
        expect(strict).toEqual(result);
    });

    it.each(['leave Drum VCA and Bass alone', 'leave Bass and Drum VCA alone'])(
        'withholds a mixed VCA and ambiguous non-VCA clause under requireUniqueTrackOwners in "%s"',
        (prompt) => {
            const drumVca = createTrack('vca-drums', 'Drum VCA', { kind: 'vca' });
            const otherBass = createTrack('track-other-bass', 'Bass');
            const project: ProjectContext = { ...context, tracks: [...context.tracks, drumVca, otherBass] };
            const original = readExplicitProtections(prompt, project);
            const strict = readExplicitProtections(prompt, project, { requireUniqueTrackOwners: true });

            expect(original.resolvedTrackClauses).toHaveLength(1);
            expect(strict.unresolved).toEqual([]);
            expect(strict.protectedTrackIds).toEqual(expect.arrayContaining(['vca-drums', bass.id, otherBass.id]));
            expect(strict.resolvedTrackClauses).toEqual([]);
        }
    );

    it('withholds a same-name VCA and audio track collision under requireUniqueTrackOwners', () => {
        const audioStrings = createTrack('track-strings-audio', 'Strings');
        const project: ProjectContext = { ...context, tracks: [...context.tracks, audioStrings] };
        const strict = readExplicitProtections('leave Strings alone', project, { requireUniqueTrackOwners: true });

        expect(strict.unresolved).toEqual([]);
        expect(strict.protectedTrackIds).toEqual(
            expect.arrayContaining([audioStrings.id, 'vca-strings', keys.id, bass.id])
        );
        expect(strict.resolvedTrackClauses).toEqual([]);
    });

    it('withholds colliding same-name VCA tracks under requireUniqueTrackOwners', () => {
        const otherStringsVca = createTrack('vca-strings-2', 'Strings', { kind: 'vca' });
        const project: ProjectContext = { ...context, tracks: [...context.tracks, otherStringsVca] };
        const strict = readExplicitProtections('leave Strings alone', project, { requireUniqueTrackOwners: true });

        expect(strict.unresolved).toEqual([]);
        expect(strict.protectedTrackIds).toEqual(
            expect.arrayContaining(['vca-strings', 'vca-strings-2', keys.id, bass.id])
        );
        expect(strict.resolvedTrackClauses).toEqual([]);
    });

    it.each(['leave Strings and the Bass clip alone', 'leave Strings and Ghost alone'])(
        'withholds a VCA mixed with an incomplete non-VCA member under requireUniqueTrackOwners in "%s"',
        (prompt) => {
            const strict = readExplicitProtections(prompt, context, { requireUniqueTrackOwners: true });

            expect(strict.unresolved).toEqual([]);
            expect(strict.protectedTrackIds).toEqual(expect.arrayContaining(['vca-strings', keys.id, bass.id]));
            expect(strict.resolvedTrackClauses).toEqual([]);
        }
    );
});

describe('headless held-state protections (#8595)', () => {
    it.each([
        ['make Vocals louder, Bass locked', [bass.id]],
        ['make Vocals louder, with Bass locked', [bass.id]],
        ['make Vocals louder, Bass locked yet mute Keys', [bass.id]],
        ['make Vocals louder, Bass locked yet leave Keys alone', [bass.id, keys.id]],
        ["make Vocals louder, Bass locked yet don't touch Keys", [bass.id, keys.id]],
        ['make Vocals louder, Bass locked yet unmute Keys', [bass.id]],
        ['revert the Keys and Drums locked', [drums.id]],
        ['turn Vocals down 3 dB, Bass frozen, Keys fixed', [bass.id, keys.id]],
        ['make Vocals louder; Bass locked', [bass.id]],
        ['make Vocals louder and Bass locked', [bass.id]],
        ['lower Vocals 3 dB and Bass locked', [bass.id]],
        ['mute Vocals and Bass locked', [bass.id]],
        ['Drums and Bass locked', [drums.id, bass.id]],
        ['Bass locked', [bass.id]],
        ['Bass frozen', [bass.id]],
        ['Bass fixed', [bass.id]],
        ['Bass safe', [bass.id]],
        ['Bass as it was', [bass.id]],
        ['Bass and Keys as they were', [bass.id, keys.id]],
        ['with Bass locked', [bass.id]],
        ['with Bass frozen', [bass.id]],
        ['with Bass fixed', [bass.id]],
        ['with Bass safe', [bass.id]],
        ['with Bass as it was', [bass.id]],
        ['with Bass and Keys as they were', [bass.id, keys.id]],
        ['lower Bass 3 dB, with Bass locked', [bass.id]],
    ])('protects the named tracks in "%s"', (prompt, expectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toHaveLength(expectedTrackIds.length);
        expect(reading.protectedTrackIds).toEqual(expect.arrayContaining(expectedTrackIds));
        expect(reading.unreadHeldClauses).toEqual([]);
        expect(reading.unresolved).toEqual([]);
    });

    it.each(['make Vocals louder, Bass pan locked', 'the Bass pan locked'])('protects Bass pan in "%s"', (prompt) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedControls).toEqual([{ trackId: bass.id, actionTypes: ['setTrackPan'] }]);
        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
        expect(reading.unresolved).toEqual([]);
    });

    it.each([
        'make the Bass fixed',
        'make the master safe',
        'make the click safe',
        'make the master and Bass safe',
        'set Bass and Keys fixed',
        'set the Bass to locked',
        'set Bass back as it was',
        'put Bass and Keys back as they were',
        'restore the Drums as they were',
        'restore Bass and Keys as they were',
        'record the Keys fixed',
        'record with the click locked',
        'loop Drums with the click locked',
        'skip locked tracks',
        'add a fixed delay',
        'set the Bass, Keys fixed',
        'make the Bass, Drums fixed',
        'restore Drums, Keys as they were',
        'revert Keys, Drums as they were',
        'set the drums and Bass fixed',
        'make the drums and Bass fixed',
        'set the loud Bass and Keys fixed',
        'the Bass is not locked',
        "the Bass isn't locked",
        'the Bass is still locked',
        'make Vocals louder, Bass locked yet',
        'make Vocals louder, Bass locked yet.',
    ])('protects nothing and refuses nothing in "%s"', (prompt) => {
        const project = {
            ...context,
            tracks: [...context.tracks, createTrack('track-master', 'Master')],
        };
        const reading = readExplicitProtections(prompt, project);

        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
        expect(reading.unresolved).toEqual([]);
    });

    it.each([
        'Keys with Bass stay locked, Drums locked',
        'let Drums with Bass stay locked, Keys locked',
        'lower Vocals 3 dB, Keys with Bass stay locked, Drums locked',
        'keep Vocals alone and make the loud Drums and Bass locked',
        'keep Vocals alone, make the loud Drums and Bass locked',
        'keep:\nVocals and\nBass locked',
        'leave:\nVocals and\nBass locked',
        'keep:\n- Vocals\n- Bass locked',
        'keep Vocals,\nBass locked',
        'keep Vocals\nand\nBass locked',
    ])('still refuses "%s" via unreadHeldClauses', (prompt) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.unreadHeldClauses.length).toBeGreaterThan(0);
    });
});
