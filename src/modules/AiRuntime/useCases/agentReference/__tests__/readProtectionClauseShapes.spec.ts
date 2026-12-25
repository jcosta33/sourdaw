import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';
import { readExplicitProtections } from '../readExplicitProtections';

function createTrack(id: string, name: string): ProjectContextTrack {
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
    };
}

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
        createTrack('track-drums', 'Drums'),
        createTrack('track-bass', 'Bass'),
        createTrack('track-vocals', 'Vocals'),
        createTrack('track-keys', 'Keys'),
    ],
    markers: [],
    sections: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

function bridge(calls: Parameters<typeof bridgeGroundedLlmToolCalls>[0]['calls'], prompt: string) {
    return bridgeGroundedLlmToolCalls({ calls, prompt, context, markerSignatures: [], sectionSignatures: [] });
}

describe('readProtectionClauseShapes (#8574)', () => {
    it.each([
        // Exact prompts from #8574
        ['turn the Vocals down 3 dB and keep these unchanged: Drums, Bass', ['track-drums', 'track-bass']],
        ['turn the Vocals down 3 dB and keep Drums exactly as they are', ['track-drums']],
        ['turn the Vocals down 3 dB and keep Drums just as is', ['track-drums']],
        ['turn the Vocals down 3 dB and keep Drums (Bass) unchanged', ['track-drums', 'track-bass']],
        ['turn the Vocals down 3 dB while Drums stay unchanged', ['track-drums']],

        // Held-state closer variants
        ['keep Drums exactly as it was', ['track-drums']],
        ['keep Drums (Bass) locked', ['track-drums', 'track-bass']],
        ['while Drums stay locked', ['track-drums']],
        ['while Drums stay locked, turn Vocals down 3 dB', ['track-drums']],
        ['keep these locked: Drums, Bass', ['track-drums', 'track-bass']],

        // Additional valid shapes
        ['keep the following tracks unchanged: Drums, Bass', ['track-drums', 'track-bass']],
        ['keep these unchanged:\nDrums, Bass', ['track-drums', 'track-bass']],
        ['keep these locked:\nDrums, Bass', ['track-drums', 'track-bass']],
        ['keep these unchanged: Drums, Bass unchanged', ['track-drums', 'track-bass']],
        ['keep these unchanged: Drums, Bass alone', ['track-drums', 'track-bass']],
        ['do not change these: Drums, Bass', ['track-drums', 'track-bass']],
        ['do not change these: Drums, Bass locked', ['track-drums', 'track-bass']],
        ['these stay unchanged: Drums, Bass', ['track-drums', 'track-bass']],
        ['these stay locked: Drums, Bass', ['track-drums', 'track-bass']],
        ['turn Vocals down 3 dB and these stay locked: Drums, Bass', ['track-drums', 'track-bass']],
        ['keep Drums completely unchanged and Bass just as is', ['track-drums', 'track-bass']],
        ['keep Drums (and Bass) unchanged', ['track-drums', 'track-bass']],
        ['keep Drums (plus Bass) unchanged', ['track-drums', 'track-bass']],
        ['keep Drums (as well as Bass) unchanged', ['track-drums', 'track-bass']],
        ['keep Drums (along with Bass) unchanged', ['track-drums', 'track-bass']],
        ['keep Drums (together with Bass) unchanged', ['track-drums', 'track-bass']],
        ['keep Drums (as well as Bass) locked', ['track-drums', 'track-bass']],
        ['keep Drums (Bass, Keys) unchanged', ['track-drums', 'track-bass', 'track-keys']],
        ['keep Drums (already mixed) unchanged', ['track-drums']],
        ['keep Drums (Bass) stay unchanged', ['track-drums', 'track-bass']],
        ['keep Drums (Bass) exactly as they are', ['track-drums', 'track-bass']],
        ['while Drums stay unchanged, turn Vocals down 3 dB', ['track-drums']],
        ['whilst Drums and Bass remain unchanged', ['track-drums', 'track-bass']],
        ['keep Drums unchanged, while Bass stays locked', ['track-drums', 'track-bass']],
        ['keep Bass while Drums stay unchanged', ['track-drums']],
    ])('protects the named tracks in "%s"', (prompt, expectedTrackIds) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.protectedTrackIds).toEqual(expect.arrayContaining(expectedTrackIds));
        expect(reading.protectedTrackIds).toHaveLength(expectedTrackIds.length);
        expect(reading.unreadHeldClauses).toEqual([]);
        expect(reading.unresolved).toEqual([]);
    });

    it('protects Drums only when the text after the colon states a separate remark', () => {
        const reading = readExplicitProtections('keep Drums unchanged: Bass is too loud', context);

        expect(reading.protectedTrackIds).toEqual(['track-drums']);
        expect(reading.unreadHeldClauses).toEqual([]);
        expect(reading.unresolved).toEqual([]);
    });

    it('protects Drums only for "keep Drums (not Bass) unchanged"', () => {
        const reading = readExplicitProtections('keep Drums (not Bass) unchanged', context);

        expect(reading.protectedTrackIds).toEqual(['track-drums']);
        expect(reading.unreadHeldClauses).toEqual([]);
        expect(reading.unresolved).toEqual([]);
    });

    it.each([
        ['keep Drums (not Bass) locked', ['keep Drums (not Bass) locked']],
        ['keep these locked: the loud Drums', ['keep these locked']],
        ['keep Drums while Bass stays locked', ['keep Drums while Bass stays locked']],
        ['keep: Drums locked', ['keep: Drums locked']],
        ['turn Vocals down 3 dB and keep Bass locked while muting Keys. Keep Drums unchanged.', ['keep Bass locked']],
        ['keep Bass, these stay locked: Drums', ['keep Bass, these stay locked']],
        ['Bass and these stay locked: Drums', ['Bass and these stay locked']],
        ['keep these unchanged: Drums, Bass locked', ['keep these unchanged: Drums, Bass locked']],
    ])('refuses "%s" via unreadHeldClauses', (prompt, expectedClauses) => {
        const reading = readExplicitProtections(prompt, context);

        expect(reading.unreadHeldClauses).toEqual(expectedClauses);
        expect(reading.unresolved).toEqual([]);
    });

    it('reports Ghost unresolved for "keep these unchanged: the Ghost track"', () => {
        const reading = readExplicitProtections('keep these unchanged: the Ghost track', context);

        expect(reading.unresolved).toEqual(['Ghost']);
        expect(reading.protectedTrackIds).toEqual([]);
        expect(reading.unreadHeldClauses).toEqual([]);
    });

    it.each(['keep Drums completely', 'turn the Vocals down 3 dB while Drums are muted'])(
        'protects nothing in "%s"',
        (prompt) => {
            const reading = readExplicitProtections(prompt, context);

            expect(reading.protectedTrackIds).toEqual([]);
            expect(reading.unreadHeldClauses).toEqual([]);
            expect(reading.unresolved).toEqual([]);
        }
    );

    it.each([
        ['turn the Vocals down 3 dB and keep these unchanged: Drums, Bass', 'track-bass'],
        ['turn the Vocals down 3 dB and keep Drums exactly as they are', 'track-drums'],
        ['turn the Vocals down 3 dB and keep Drums just as is', 'track-drums'],
        ['turn the Vocals down 3 dB and keep Drums (Bass) unchanged', 'track-bass'],
        ['turn the Vocals down 3 dB, while Drums stay unchanged', 'track-drums'],
    ])('allows Vocals in "%s" and rejects protected track %s', (prompt, protectedId) => {
        const editVocals = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -3 } }],
            prompt
        );
        const editProtected = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: protectedId, deltaDb: -3 } }],
            prompt
        );

        expect(editVocals.rejections).toEqual([]);
        expect(editVocals.actions).toHaveLength(1);
        expect(editProtected.actions).toEqual([]);
        expect(editProtected.rejections.map((entry) => entry.reason)).toEqual([
            'Provider target trackId does not match the uniquely grounded project reference',
        ]);
    });

    it.each([
        ['turn the Bass down 3 dB and keep these unchanged: Drums, Bass', 'track-bass', 'Bass'],
        ['turn the Drums down 3 dB and keep Drums exactly as they are', 'track-drums', 'Drums'],
        ['turn the Drums down 3 dB and keep Drums just as is', 'track-drums', 'Drums'],
        ['turn the Bass down 3 dB and keep Drums (Bass) unchanged', 'track-bass', 'Bass'],
        ['turn the Drums down 3 dB, while Drums stay unchanged', 'track-drums', 'Drums'],
    ])('blocks editing protected track named as target in "%s"', (prompt, protectedId, protectedName) => {
        const editProtected = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: protectedId, deltaDb: -3 } }],
            prompt
        );

        expect(editProtected.actions).toEqual([]);
        expect(editProtected.rejections.map((entry) => entry.reason)).toEqual([
            `Request changes "${protectedName}", which a protection in it leaves alone`,
        ]);
    });

    it('blocks lowering Bass when the prompt says "lower Bass 3 dB, with Bass locked" (#8595)', () => {
        const editProtected = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: -3 } }],
            'lower Bass 3 dB, with Bass locked'
        );

        expect(editProtected.actions).toEqual([]);
        expect(editProtected.rejections.map((entry) => entry.reason)).toEqual([
            'Request changes "Bass", which a protection in it leaves alone',
        ]);
    });

    it('allows Vocals and rejects Bass for "make Vocals 3 dB louder, Bass locked" (#8595)', () => {
        const editVocals = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: 3 } }],
            'make Vocals 3 dB louder, Bass locked'
        );
        const editBass = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: 3 } }],
            'make Vocals 3 dB louder, Bass locked'
        );

        expect(editVocals.rejections).toEqual([]);
        expect(editVocals.actions).toHaveLength(1);
        expect(editBass.actions).toEqual([]);
        expect(editBass.rejections.map((entry) => entry.reason)).toEqual([
            'Provider target trackId does not match the uniquely grounded project reference',
        ]);
    });
});
