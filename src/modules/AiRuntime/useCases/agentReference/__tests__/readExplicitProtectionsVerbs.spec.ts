import { describe, expect, it } from 'vitest';

import { getCanonicalTrackRole } from '#/modules/Project/useCases';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { readExplicitProtections } from '../readExplicitProtections';

function createTrack(id: string, name: string, kind: 'audio' | 'bus' = 'audio'): ProjectContextTrack {
    return {
        id,
        name,
        kind,
        canonicalRole: getCanonicalTrackRole({ track: { id, name, kind, clips: [], devices: [] } }),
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

function buildProject(tracks: ProjectContextTrack[]): ProjectContext {
    return {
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
        tracks,
        markers: [],
        sections: [],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'mix',
        playheadPosition: 0,
    };
}

const guitar = createTrack('track-guitar', 'Guitar');
const vocals = createTrack('track-vocals', 'Vocals');
const drums = createTrack('track-drums', 'Drums');
const bass = createTrack('track-bass', 'Bass');
const keys = createTrack('track-keys', 'Keys');
const context = buildProject([guitar, vocals, drums, bass, keys]);

const NOTHING = {
    resolvedTrackClauses: expect.any(Array),
    unresolved: [],
    unreadHeldClauses: [],
    protectedTrackIds: [],
    namedTrackIds: expect.any(Array),
    protectedControls: [],
};

describe('readExplicitProtections over protect, maintain and preserve', () => {
    it.each([
        ['keep Vocals unchanged and lower Guitar', [vocals.id]],
        ['protect the Vocals while you lower Guitar', [vocals.id]],
        ['maintain Bass as it was and lower Guitar', [bass.id]],
        ['please preserve the Keys and lower Guitar', [keys.id]],
    ])('"%s" protects exactly the object the verb names', (prompt, protectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual(protectedTrackIds);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        ['lower Guitar while protecting the Vocals', [vocals.id]],
        ['lower Guitar while preserving the Keys', [keys.id]],
        ['lower Guitar, maintaining Bass unchanged', [bass.id]],
    ])('"%s" reads the gerund as its verb', (prompt, protectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual(protectedTrackIds);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        ['maintain Keys and Bass as they were', [keys.id, bass.id]],
        ['protect Vocals and Drums', [vocals.id, drums.id]],
        ['protect the Vocals, lower Guitar', [vocals.id]],
    ])('"%s" closes through held states and lists', (prompt, protectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual(protectedTrackIds);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        'protect the Vocals whilst you lower Guitar',
        'protect the Vocals when you lower Guitar',
        'protect the Vocals as you lower Guitar',
        'protect the Vocals as we lower Guitar',
        'protect the Vocals as I lower Guitar',
        'protect the Vocals by lowering Guitar',
    ])('"%s" ends the self-closing object where the other clause opens', (prompt) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual([vocals.id]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        ['preserve the Keys and mute Guitar', [keys.id]],
        ['protect Vocals and solo Drums', [vocals.id]],
        ['lower Guitar 2 dB, preserving the Keys, and pan Bass left', [keys.id]],
        ['clear all solos while preserving Keys, and mute Guitar', [keys.id]],
    ])('"%s" ends the self-closing object before the track-state instruction', (prompt, protectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual(protectedTrackIds);
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        ['preserve the level and pan of the Vocals', vocals.id, ['setTrackGain', 'setTrackPan']],
        ['preserve the mute and solo of the Vocals', vocals.id, ['muteTrack', 'soloTrack']],
        ['protect the fader and mute on Drums', drums.id, ['setTrackGain', 'muteTrack']],
        ['preserve the pan of Vocals and mute Guitar', vocals.id, ['setTrackPan']],
    ])('"%s" protects exactly those controls', (prompt, trackId, actionTypes) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.protectedControls).toEqual([{ trackId, actionTypes: expect.arrayContaining(actionTypes) }]);
        expect(reading.protectedControls[0]?.actionTypes).toHaveLength(actionTypes.length);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        'protect the Vocals & mute Guitar',
        'protect the Vocals plus mute Guitar',
        'protect the Vocals and output Guitar',
        'protect the Vocals - mute Guitar',
        'protect the Vocals – mute Guitar',
        'protect the Vocals — mute Guitar',
        'protect the Vocals—mute Guitar',
        'protect the Vocals (mute Guitar)',
        'protect the Vocals and mute Guitar and Bass',
        'protect the Vocals and route the Guitar to the Bass',
        'protect the Vocals and also mute Guitar and Bass',
        'protect the Vocals and then solo Drums and Bass',
        'protect the Vocals and mute track 2',
        'protect (the Vocals)',
        'preserve the Vocals (and mute Guitar)',
        'protect the Vocals, please mute Guitar and Bass',
        'protect the Vocals and mute "Guitar"',
        "protect the Vocals and mute 'Guitar'",
        'protect the Vocals and mute “Guitar”',
        'protect the Vocals and solo "Guitar"',
    ])('"%s" ends the object where the next instruction opens', (prompt) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual([vocals.id]);
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        'preserve the balance between Guitar and Bass',
        'preserve the balance among Guitar, Drums and Bass',
        'preserve the balance across Guitar and Bass',
        'preserve the energy in Drums and Bass',
        'preserve the balance in-between Guitar and Bass',
    ])('"%s" states a relation or place, which names nothing to protect', (prompt) => {
        expect(readExplicitProtections(prompt, context)).toEqual(NOTHING);
    });

    it.each([
        'protect the Vocals in the chorus',
        'protect the Vocals between bars 4 and 8',
        'protect the Vocals across the song',
        'protect the Vocals in-between the verses',
        'protect the Vocals -in the chorus- and mute Guitar',
        'protect the Vocals -while you mute Guitar',
        'protect the Vocals--while you mute Guitar',
        'protect the Vocals-while you mute Guitar',
        'protect the Vocals by fading-out Guitar',
    ])('"%s" ends the object before a place, a stretch or a clause of its own', (prompt) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual([vocals.id]);
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it('reads a hyphenated "plug-in" beside a track name as protecting nothing', () => {
        expect(readExplicitProtections('protect the Vocals plug-in', context)).toEqual(NOTHING);
    });

    it.each([
        ['protect the drums, bass and keys', [drums.id, bass.id, keys.id]],
        ['preserve Keys as well as Bass', [keys.id, bass.id]],
        ['protect the fade-in and the Vocals', [vocals.id]],
        ['protect the count-in, Drums and Bass', [drums.id, bass.id]],
    ])('"%s" keeps every member of the object', (prompt, protectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual(protectedTrackIds);
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each(['preserve the Vocals volume and pan settings', 'keep the Vocals volume and pan settings unchanged'])(
        '"%s" protects the whole track, as settings names every operation',
        (prompt) => {
            const reading = readExplicitProtections(prompt, context);

            expect(reading.protectedTrackIds).toEqual([vocals.id]);
            expect(reading.protectedControls).toEqual([]);
            expect(reading.unresolved).toEqual([]);
            expect(reading.unreadHeldClauses).toEqual([]);
        }
    );

    it('keeps a listed word with no object after it as a member of a self-closing object', () => {
        const reading = readExplicitProtections('preserve the Vocals mute and solo', context);

        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.protectedControls).toEqual([
            { trackId: vocals.id, actionTypes: expect.arrayContaining(['muteTrack', 'soloTrack']) },
        ]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it('reads a track named like an instruction verb as a member, not a verb', () => {
        const soloGuitar = createTrack('track-solo-guitar', 'Solo Guitar');
        const project = buildProject([guitar, keys, soloGuitar]);

        const reading = readExplicitProtections('preserve Keys and Solo Guitar', project);

        expect(reading.protectedTrackIds).toEqual([keys.id, soloGuitar.id]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it('keeps a member separator "as well as" inside a self-closing object', () => {
        const reading = readExplicitProtections('preserve Keys as well as Bass', context);

        expect(reading.protectedTrackIds).toEqual([keys.id, bass.id]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each(['maintain the Vocals level', 'hold the Drums fader'])('"%s" protects nothing', (prompt) => {
        expect(readExplicitProtections(prompt, context)).toEqual(NOTHING);
    });

    it('refuses a held word closing a protection main would drop silently', () => {
        const reading = readExplicitProtections('maintain the delay fixed and lower Guitar', context);

        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual(['maintain the delay fixed']);
    });

    it('reads "maintain ... locked to the grid" exactly as "keep ... locked to the grid"', () => {
        const maintained = readExplicitProtections('maintain the snare locked to the grid', context);
        const kept = readExplicitProtections('keep the snare locked to the grid', context);

        expect(maintained.unreadHeldClauses).toEqual(['maintain the snare locked']);
        expect(kept.unreadHeldClauses).toEqual(['keep the snare locked']);
        expect({ ...maintained, unreadHeldClauses: [] }).toEqual({ ...kept, unreadHeldClauses: [] });
    });

    it('protects only the control a self-closing protection names', () => {
        expect(readExplicitProtections('protect the Vocals fader and lower Guitar', context)).toEqual({
            ...NOTHING,
            protectedControls: [{ trackId: vocals.id, actionTypes: ['setTrackGain'] }],
        });
    });

    it('protects the tracks of a role family a self-closing protection names', () => {
        const kick = createTrack('track-kick', 'Kick');
        const snare = createTrack('track-snare', 'Snare');
        const project = buildProject([kick, snare, guitar, vocals]);

        const reading = readExplicitProtections('preserve the drums and lower Guitar', project);

        expect(reading.protectedTrackIds).toEqual([kick.id, snare.id]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        'hold the note for two bars',
        'maintain 120 bpm',
        'maintain the groove',
        'hold the Drums for two bars',
        'preserve transients',
        'preserve the transients on the Drums',
        'brighten Vocals while preserving its warmth',
        'protect the Vocals from clipping',
        'keep the hold time unchanged',
        'maintain the Vocals and lower Guitar',
    ])('"%s" protects nothing and refuses nothing', (prompt) => {
        expect(readExplicitProtections(prompt, context)).toEqual(NOTHING);
    });

    it.each([
        'set the gate hold to fixed',
        'set gate hold to fixed',
        'set the hold back as it was',
        'set the hold time back as it was',
        'set the gate hold time to fixed',
        'make the gate hold fixed',
        'with the hold locked',
        'set the hold at a safe value',
        'turn the Guitar down 3 dB and hold',
        'keep the hold unchanged',
        'leave the hold alone',
        'set the gate hold value to fixed',
        'set the gate hold setting back as it was',
        'set gate hold 20 ms fixed',
    ])('"%s" names a hold setting and protects and refuses nothing', (prompt) => {
        expect(readExplicitProtections(prompt, context)).toEqual(NOTHING);
    });

    it.each([
        ['keep the Vocals and the hold unchanged', [vocals.id]],
        ['keep the Vocals and the gate hold setting unchanged', [vocals.id]],
    ])('"%s" still protects the named track', (prompt, protectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual(protectedTrackIds);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it('reads a hold setting beside a real protection', () => {
        const reading = readExplicitProtections('set the hold to 20 ms and keep Drums unchanged', context);

        expect(reading.protectedTrackIds).toEqual([drums.id]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it('refuses a self-closing protection of a track that does not exist', () => {
        const reading = readExplicitProtections('preserve the Ghost track and lower Guitar', context);

        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.unresolved).toEqual(['Ghost']);
    });

    it('refuses a held state it cannot read after maintain', () => {
        const reading = readExplicitProtections('maintain the Overall Level locked and lower Guitar', context);

        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual(['maintain the Overall Level locked']);
    });

    it.each([
        'add a limiter to protect Guitar',
        'add a limiter to protect the Drums',
        'add a limiter to protect the Drums in the chorus',
        'add a limiter to the Drums to protect the Drums',
        'add a limiter protecting the Drums',
        'add a compressor to preserve the Vocals',
        'add a limiter that will protect the Drums',
        'add a limiter so we can protect the Drums',
        'add a limiter to help protect the Drums',
        'add a limiter for protecting the Drums',
        'to protect the Drums, add a limiter to the Drums',
        'add a limiter to the Drums, to protect the Drums',
        'in order to preserve the Drums, add a limiter to the Drums',
        'lower Guitar 3 dB to protect the Vocals',
        'add a limiter to protect the Drums at a fixed ceiling',
    ])('"%s" states a purpose, which protects and refuses nothing', (prompt) => {
        expect(readExplicitProtections(prompt, context)).toEqual(NOTHING);
    });

    it.each([
        ['lower Guitar 2 dB to protect the mix, not the Keys', [keys.id]],
        ['add a limiter to protect the Drums, Vocals stay locked', [vocals.id]],
        ['add a limiter to protect the Drums and keep the Vocals unchanged', [vocals.id]],
        ['keep the Vocals and solo protect unchanged', [vocals.id]],
        ['lower Guitar 2 dB to keep the Vocals unchanged', [vocals.id]],
        ['lower Guitar 2 dB to preserve the Vocals unchanged', [vocals.id]],
    ])('"%s" protects exactly what stands beside the purpose', (prompt, protectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual(protectedTrackIds);
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        ['lower Guitar 2 dB and protect the Vocals', [vocals.id]],
        ['lower Guitar 2 dB, protecting the Vocals', [vocals.id]],
        ['lower Guitar 2 dB while preserving the Vocals', [vocals.id]],
        ['lower Guitar 2 dB, and please protect the Vocals', [vocals.id]],
        ['can you protect the Vocals and lower Guitar', [vocals.id]],
        ['lower Guitar 2 dB - protect the Vocals', [vocals.id]],
        ['lower Guitar 2 dB (protect the Vocals)', [vocals.id]],
    ])('"%s" protects where the verb opens a clause', (prompt, protectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual(protectedTrackIds);
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });
});
