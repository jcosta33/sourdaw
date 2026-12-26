import { describe, expect, it } from 'vitest';

import { getCanonicalTrackRole } from '#/modules/Project/useCases';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { readExplicitProtections } from '../readExplicitProtections';

function createTrack(id: string, name: string): ProjectContextTrack {
    return {
        id,
        name,
        kind: 'audio',
        canonicalRole: getCanonicalTrackRole({ track: { id, name, kind: 'audio', clips: [], devices: [] } }),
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

const riff = {
    id: 'clip-riff',
    name: 'Riff',
    type: 'audio' as const,
    startBeat: 0,
    endBeat: 8,
    gain: 1,
    locked: false,
    noteCount: 0,
};
const guitar = createTrack('track-guitar', 'Guitar');
const vocals = { ...createTrack('track-vocals', 'Vocals'), clipCount: 1, clips: [riff] };
const drums = createTrack('track-drums', 'Drums');
const bass = createTrack('track-bass', 'Bass');
const keys = createTrack('track-keys', 'Keys');
const context = buildProject([guitar, vocals, drums, bass, keys]);

describe('the plain list protect or preserve names', () => {
    it.each([
        ['lower Guitar 2 dB and protect the Vocals', [vocals.id]],
        ['preserve the Keys and mute Guitar', [keys.id]],
        ['lower Guitar 2 dB, preserving the Vocals', [vocals.id]],
        ['lower Guitar 2 dB while protecting the Vocals', [vocals.id]],
        ['protect Vocals, Bass and Keys, then lower Guitar 2 dB', [vocals.id, bass.id, keys.id]],
        ['protect the Vocals, Bass, and Keys and lower Guitar 2 dB', [vocals.id, bass.id, keys.id]],
        ['protect the Vocals. Lower Guitar 2 dB', [vocals.id]],
        ['protect the Vocals; lower Guitar 2 dB', [vocals.id]],
        ['- lower Guitar 2 dB\n- protect the Vocals\n- mute Bass', [vocals.id]],
        ['can you protect the Vocals and lower Guitar 2 dB', [vocals.id]],
        ['protect the Vocals and mute "Guitar"', [vocals.id]],
        ['protect the Vocals but lower Guitar 2 dB', [vocals.id]],
        ['protect the Vocals and take Guitar down 2 dB', [vocals.id]],
        ['protect the Vocals and keep the Drums unchanged, lower Guitar 2 dB', [drums.id, vocals.id]],
        ['protect the Vocals, preserve the Keys and lower Guitar 2 dB', [vocals.id, keys.id]],
        ['protect the Vocals while you lower Guitar', [vocals.id]],
        ['protect the Vocals and Bass, while lowering Guitar 2 dB', [vocals.id, bass.id]],
    ])('"%s" protects exactly the listed tracks by name', (prompt, trackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds.toSorted()).toEqual(trackIds.toSorted());
        expect(reading.namedTrackIds.toSorted()).toEqual(trackIds.toSorted());
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        'add a limiter to protect the Drums',
        'protect the Riff clip and lower Guitar 2 dB',
        'protect the second track and lower Guitar 2 dB',
        'protect this track and lower Guitar 2 dB',
        'protect the Vocals and on Guitar, add a limiter',
        'protect the Vocals locked to the grid, lower Guitar 2 dB',
        'lower Guitar 2 dB and protect the Vocals to be safe',
        'protect the Vocals please and lower Guitar 2 dB',
        'lower Guitar 2 dB, preserving the Guitar and Vocals balance',
        'mute Bass, preserving the balance of Guitar and Bass',
        'protect the Vocals level and lower Guitar 2 dB',
        'protect the Vocals during the chorus and lower Guitar 2 dB',
        'protect the Vocals and Guitar down 2 dB',
        'protect the loud Vocals locked to the grid, lower Guitar 2 dB',
    ])('"%s" adds no protection and refuses nothing', (prompt) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it('protects both tracks when a closed protect clause follows an open keep clause', () => {
        const reading = readExplicitProtections('keep the Drums and protect the Vocals unchanged', context);

        expect(reading.protectedTrackIds.toSorted()).toEqual([drums.id, vocals.id].toSorted());
    });

    it('leaves a control protection after another instruction as it reads', () => {
        const reading = readExplicitProtections(
            'protect the headroom and on Guitar, add a limiter, keep its pan unchanged',
            context
        );

        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.protectedControls).toEqual([{ trackId: guitar.id, actionTypes: ['setTrackPan'] }]);
    });

    it('protects every track a shared name denotes, outside the consumed clauses when owners must be unique', () => {
        const prompt = 'protect the Lead and lower Guitar 2 dB';
        const shared = buildProject([guitar, createTrack('track-lead-a', 'Lead'), createTrack('track-lead-b', 'Lead')]);
        const clause = { start: 0, end: 'protect the Lead'.length };

        const reading = readExplicitProtections(prompt, shared);
        const unique = readExplicitProtections(prompt, shared, { requireUniqueTrackOwners: true });

        expect(reading.protectedTrackIds.toSorted()).toEqual(['track-lead-a', 'track-lead-b']);
        expect(unique.protectedTrackIds.toSorted()).toEqual(['track-lead-a', 'track-lead-b']);
        expect(reading.resolvedTrackClauses).toContainEqual(clause);
        expect(unique.resolvedTrackClauses).not.toContainEqual(clause);
    });
});

describe('the closed list maintain or hold names', () => {
    it.each([
        ['maintain Bass as it was and lower Guitar', [bass.id]],
        ['hold Drums unchanged and lower Guitar', [drums.id]],
        ['maintain Bass unchanged and lower Guitar', [bass.id]],
        ['maintain Bass untouched and lower Guitar', [bass.id]],
        ['maintain Bass locked and lower Guitar', [bass.id]],
        ['maintain Bass frozen and lower Guitar', [bass.id]],
        ['maintain Bass fixed and lower Guitar', [bass.id]],
        ['maintain Bass safe and lower Guitar', [bass.id]],
        ['maintain Bass as is and lower Guitar', [bass.id]],
        ['maintain Bass as it is and lower Guitar', [bass.id]],
        ['maintain Bass as they are and lower Guitar', [bass.id]],
        ['maintain Bass as they were and lower Guitar', [bass.id]],
        ['maintain Bass intact and lower Guitar', [bass.id]],
        ['maintain Bass the same and lower Guitar', [bass.id]],
        ['maintain Bass exactly as it was and lower Guitar', [bass.id]],
        ['hold Drums completely unchanged and lower Guitar', [drums.id]],
        ['maintaining Bass as it was, lower Guitar 2 dB', [bass.id]],
        ['holding Drums unchanged, lower Guitar 2 dB', [drums.id]],
        ['maintain Bass and Keys as they were and lower Guitar', [bass.id, keys.id]],
        ['lower Guitar 2 dB while holding Drums unchanged', [drums.id]],
        ['please hold Drums unchanged; lower Guitar 2 dB', [drums.id]],
        ['protect the Vocals, maintain Bass as it was and lower Guitar', [vocals.id, bass.id]],
        ['hold Drums unchanged and maintain Bass as it was, lower Guitar', [drums.id, bass.id]],
    ])('"%s" protects exactly the listed tracks by name', (prompt, trackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds.toSorted()).toEqual(trackIds.toSorted());
        expect(reading.namedTrackIds.toSorted()).toEqual(trackIds.toSorted());
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each([
        'turn the Guitar down 2 dB to maintain safe headroom',
        'turn the Guitar down 2 dB to maintain locked timing',
        'turn the Guitar down 2 dB to maintain fixed levels',
        'set the gate hold value to fixed and turn the Guitar down 3 dB',
        'set the gate hold setting back as it was and turn the Guitar down 3 dB',
        'set gate hold 20 ms fixed and turn the Guitar down 3 dB',
        'hold the note for two bars',
        'maintain the groove',
        'hold Drums locked to the grid, lower Guitar 2 dB',
        'maintain Bass and lower Guitar',
        'hold Drums and lower Guitar',
        'maintain Bass alone and lower Guitar',
        'hold Drums be and lower Guitar',
        'maintain Bass should not change and lower Guitar',
    ])('"%s" adds no protection and refuses nothing', (prompt) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.protectedControls).toEqual([]);
        expect(reading.unresolved).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each(['hold the Note for two bars', 'maintain the Groove'])(
        '"%s" adds no protection even when a track shares the noun',
        (prompt) => {
            const withNounTracks = buildProject([
                guitar,
                createTrack('track-note', 'Note'),
                createTrack('track-groove', 'Groove'),
            ]);
            const reading = readExplicitProtections(prompt, withNounTracks);

            expect(reading.protectedTrackIds).toEqual([]);
            expect(reading.protectedControls).toEqual([]);
            expect(reading.unresolved).toEqual([]);
            expect(reading.unreadHeldClauses).toEqual([]);
        }
    );

    it('preserves existing readings for mixed maintain and gate hold prompts', () => {
        const mixedMaintain = readExplicitProtections("don't touch the Drums and maintain Vocals and Keys", context);
        expect(mixedMaintain.protectedTrackIds.toSorted()).toEqual([drums.id, keys.id].toSorted());

        const gateHold = readExplicitProtections('keep the Vocals and the gate hold setting unchanged', context);
        expect(gateHold.protectedTrackIds).toEqual([vocals.id]);
        expect(gateHold.unresolved).toEqual([]);
        expect(gateHold.unreadHeldClauses).toEqual([]);
    });

    it('includes the closer span in consumed clauses only when track owners are unique', () => {
        const prompt = 'hold the Lead unchanged and lower Guitar 2 dB';
        const shared = buildProject([guitar, createTrack('track-lead-a', 'Lead'), createTrack('track-lead-b', 'Lead')]);
        const clause = { start: 0, end: 'hold the Lead unchanged'.length };

        const reading = readExplicitProtections(prompt, shared);
        const unique = readExplicitProtections(prompt, shared, { requireUniqueTrackOwners: true });

        expect(reading.protectedTrackIds.toSorted()).toEqual(['track-lead-a', 'track-lead-b']);
        expect(unique.protectedTrackIds.toSorted()).toEqual(['track-lead-a', 'track-lead-b']);
        expect(reading.resolvedTrackClauses).toContainEqual(clause);
        expect(unique.resolvedTrackClauses).not.toContainEqual(clause);
    });
});
