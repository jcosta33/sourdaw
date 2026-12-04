import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';

type ProjectTrack = ProjectContext['tracks'][number];

function createTrack({ id, name }: { id: string; name: string }): ProjectTrack {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 1,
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
        createTrack({ id: 'track-vocals', name: 'Vocals' }),
        createTrack({ id: 'track-snare', name: 'Snare' }),
        createTrack({ id: 'track-kick-in', name: 'Kick-In' }),
        createTrack({ id: 'track-kick-snare', name: 'Kick/Snare' }),
    ],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

function ground(prompt: string, trackIds: readonly string[]) {
    return bridgeGroundedLlmToolCalls({
        calls: trackIds.map((trackId) => ({ name: 'setTrackGain', arguments: { trackId, deltaDb: -2 } })),
        prompt,
        context,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

const BOTH = ['track-vocals', 'track-snare'];

function describeRangeRefusal(qualifier: string): string {
    return `setTrackGain changes the level for the whole song; "${qualifier}" limits it to part of the song. Drop that range, or ask for volume automation over that section.`;
}
const CUTS = 'turn Vocals down 2 dB and turn Snare down 2 dB';

describe('a retraction or qualifier trailing a clause the splitter does not cut', () => {
    it.each(['-', '—', ':', '/', '?', '!', '--', '~', '*', '\t', '(', ' '])(
        'grounds nothing for a retraction after the separator %j',
        (separator) => {
            const result = ground(`${CUTS}${separator}forget that`, BOTH);
            expect(result.actions).toEqual([]);
        }
    );

    it.each([
        'forget that',
        'scratch that',
        'cancel that',
        'just kidding',
        'actually no',
        'no wait',
        'oops',
        'skip it',
    ])('grounds nothing for the retraction %j after a dash', (retraction) => {
        const result = ground(`${CUTS} - ${retraction}`, BOTH);
        expect(result.actions).toEqual([]);
    });

    it.each([
        'forget that',
        'scratch that',
        'cancel that',
        'just kidding',
        'actually no',
        'no wait',
        'oops',
        'skip it',
    ])('grounds nothing for the retraction %j after a comma', (retraction) => {
        expect(ground(`${CUTS}, ${retraction}`, BOTH).actions).toEqual([]);
        expect(ground(`turn Vocals down 2 dB, ${retraction}`, ['track-vocals']).actions).toEqual([]);
    });

    it.each(['in the chorus', 'only for now', 'over 4 bars'])('grounds nothing for the qualifier %j', (qualifier) => {
        expect(ground(`turn Vocals down 2 dB ${qualifier}`, ['track-vocals']).actions).toEqual([]);
        expect(ground(`turn Vocals down 2 dB, ${qualifier}`, ['track-vocals']).actions).toEqual([]);
        expect(ground(`${CUTS}, ${qualifier}`, BOTH).actions).toEqual([]);
    });

    it.each(['in the chorus', 'over 4 bars'])('names the range %j when it refuses the cut', (qualifier) => {
        const result = ground(`turn Vocals down 2 dB, ${qualifier}`, ['track-vocals']);

        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: describeRangeRefusal(qualifier) },
        ]);
    });

    it.each(['hello there', 'hello, in the chorus', 'turn Vocals down 2 dB, only for now'])(
        'keeps the generic reason for "%s", which states no range',
        (prompt) => {
            const result = ground(prompt, ['track-vocals']);

            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
            ]);
        }
    );

    // The masking turns a section named like a track into a reference, so only the range reader, which reads the
    // unmasked text, sees that "in Snare" names a stretch of the song.
    it('grounds nothing for a range in the section named like the track Snare', () => {
        const name = 'Snare';
        const sectionContext: ProjectContext = {
            ...context,
            sections: [{ id: 'section-probe', name, startBeat: 32, endBeat: 48 }],
        };

        const result = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
            prompt: `turn Vocals down 2 dB, in ${name}`,
            context: sectionContext,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
    });

    describe('a clause naming a track that is no section', () => {
        const VOCALS_CUT = [{ type: 'setTrackGain', payload: { trackId: 'track-vocals', deltaDb: -2 } }];
        const kickInSection: ProjectContext = {
            ...context,
            sections: [{ id: 'section-kick-in', name: 'Kick-In', startBeat: 32, endBeat: 48 }],
        };

        function groundVocalsCut(prompt: string, projectContext: ProjectContext) {
            return bridgeGroundedLlmToolCalls({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
                prompt,
                context: projectContext,
                markerSignatures: [],
                sectionSignatures: [],
            });
        }

        it.each(['in Kick-In', 'in Kick - In'])(
            'keeps the cut grounded for "%s" while no section carries that name',
            (clause) => {
                const result = groundVocalsCut(`turn Vocals down 2 dB, ${clause}`, context);

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual(VOCALS_CUT);
            }
        );

        it.each(['Kick-In', 'Kick - In'])('refuses the cut for "in %s" once a section carries that name', (name) => {
            const result = groundVocalsCut(`turn Vocals down 2 dB, in ${name}`, {
                ...context,
                sections: [{ id: 'section-kick-in', name, startBeat: 32, endBeat: 48 }],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: describeRangeRefusal(`in ${name}`) },
            ]);
        });

        it('keeps the generic reason when "in Kick-In" follows a clause that grounds no cut', () => {
            const result = groundVocalsCut('hello, in Kick-In', kickInSection);

            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
            ]);
        });

        it('grounds the cut alone with the same section present and no clause after it', () => {
            const result = groundVocalsCut('turn Vocals down 2 dB', kickInSection);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual(VOCALS_CUT);
        });
    });

    it.each(['thanks', 'please', 'because it is too loud', 'leave Snare alone'])(
        'still grounds the cut when a clause cut off after it is %j',
        (clause) => {
            const result = ground(`turn Vocals down 2 dB, ${clause}`, ['track-vocals']);
            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        }
    );

    it.each([CUTS, `${CUTS}.`, 'turn Vocals down 2 dB, turn Snare down 2 dB.', `${CUTS}!`])(
        'still grounds the plain request %j',
        (prompt) => {
            const result = ground(prompt, BOTH);
            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(2);
        }
    );

    it.each([
        ['turn Kick-In down 2 dB', 'track-kick-in'],
        ['turn Kick/Snare down 2 dB', 'track-kick-snare'],
    ])('still grounds the track named in %j', (prompt, trackId) => {
        const result = ground(prompt, [trackId]);
        expect(result.rejections).toEqual([]);
        expect(result.actions).toHaveLength(1);
    });
});
