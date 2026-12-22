import { describe, expect, it } from 'vitest';

import {
    getExecutableAppActionGroundingCatalog,
    getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';
import { refusesCreativeWholePromptScope } from '../refusesCreativeWholePromptScope';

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

    it.each([
        'thanks',
        'please',
        'because it is too loud',
        'leave Snare alone',
        'leave Snare as proposed',
        'Snare stays the way it is',
        'with Snare as is',
        'the fader of Snare unchanged',
    ])('still grounds the cut when a clause cut off after it is %j', (clause) => {
        const result = ground(`turn Vocals down 2 dB, ${clause}`, ['track-vocals']);
        expect(result.rejections).toEqual([]);
        expect(result.actions).toHaveLength(1);
    });

    it('grounds nothing when an added object name matches a later trailing retraction', () => {
        const result = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'addTrack', arguments: { name: 'Forget That', kind: 'audio' } }],
            prompt: 'add an audio track named "Forget That", forget that',
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
    });

    it.each(['forget that', 'no wait'])(
        'grounds nothing for trailing "%s" even when a project track shares its name',
        (cue) => {
            const namedContext: ProjectContext = {
                ...context,
                tracks: [
                    ...context.tracks,
                    createTrack({ id: 'track-forget-that', name: 'Forget That' }),
                    createTrack({ id: 'track-no-wait', name: 'No Wait' }),
                ],
            };
            const result = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
                prompt: `turn Vocals down 2 dB, ${cue}`,
                context: namedContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.actions).toEqual([]);
        }
    );

    it.each([
        ['mute Vocals - just kidding', [{ name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } }]],
        ['mute Vocals, just kidding', [{ name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } }]],
        ['mute Vocals - no wait', [{ name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } }]],
        ['mute Vocals - oops', [{ name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } }]],
        ['pan Vocals 20% left - oops', [{ name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: -20 } }]],
        [
            'set Vocals gain to 80% - oops',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.8 } }],
        ],
        [
            'set Vocals volume to 75% - only for now',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.75 } }],
        ],
        [
            'turn Vocals down 2 dB because it is clipping - just kidding',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
        ],
    ] as const)('grounds nothing for retracted or qualified non-level/post-reason request %j', (prompt, calls) => {
        const result = bridgeGroundedLlmToolCalls({
            calls,
            prompt,
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
    });

    it('still grounds the replacement after "no wait" in "turn Vocals up 2 dB, no wait, turn Vocals down 2 dB"', () => {
        const result = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
            prompt: 'turn Vocals up 2 dB, no wait, turn Vocals down 2 dB',
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: 'track-vocals', deltaDb: -2 } }]);
    });

    it('drops a level cut when a courtesy clause sits before a trailing range and names the range', () => {
        const result = ground('turn Vocals down 2 dB, please, in the chorus', ['track-vocals']);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: describeRangeRefusal('in the chorus') },
        ]);
    });

    it('drops a level cut when a courtesy clause sits before a trailing retraction', () => {
        const result = ground('turn Vocals down 2 dB, thanks, just kidding', ['track-vocals']);

        expect(result.actions).toEqual([]);
    });

    it.each([
        [
            'turn Vocals down 2 dB, and forget that',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
        ],
        ['mute Vocals and forget that', [{ name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } }]],
        [
            'mute Vocals, forget that, pan Snare 20% left',
            [{ name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } }],
        ],
        [
            'turn Vocals down 2 dB, forget that please',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
        ],
        [
            'pan Vocals 20% left and forget that',
            [{ name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: -20 } }],
        ],
    ] as const)('grounds nothing for %j even when a project track is named "Forget That"', (prompt, calls) => {
        const namedContext: ProjectContext = {
            ...context,
            tracks: [...context.tracks, createTrack({ id: 'track-forget-that', name: 'Forget That' })],
        };
        const result = bridgeGroundedLlmToolCalls({
            calls,
            prompt,
            context: namedContext,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
    });

    it('still grounds muting both tracks when a project track is named "Forget That" in "mute Vocals and mute Forget That"', () => {
        const namedContext: ProjectContext = {
            ...context,
            tracks: [...context.tracks, createTrack({ id: 'track-forget-that', name: 'Forget That' })],
        };
        const result = bridgeGroundedLlmToolCalls({
            calls: [
                { name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } },
                { name: 'muteTrack', arguments: { trackId: 'track-forget-that', muted: true } },
            ],
            prompt: 'mute Vocals and mute Forget That',
            context: namedContext,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toHaveLength(2);
    });

    it.each([
        ['duplicate Forget That', [{ name: 'duplicateTrack', arguments: { trackId: 'track-forget-that' } }]],
        [
            'turn up Forget That 2 dB',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-forget-that', deltaDb: 2 } }],
        ],
        [
            'turn Vocals down 2 dB, but not Forget That',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
        ],
        [
            'turn Vocals down 2 dB, not Oops',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
        ],
        [
            'mute Vocals, excluding No Wait',
            [{ name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } }],
        ],
        ['arm for recording Oops', [{ name: 'armTrack', arguments: { trackId: 'track-oops', armed: true } }]],
    ] as const)('still grounds valid command %j targeting or excepting a cue-named track', (prompt, calls) => {
        const namedContext: ProjectContext = {
            ...context,
            tracks: [
                ...context.tracks,
                createTrack({ id: 'track-forget-that', name: 'Forget That' }),
                createTrack({ id: 'track-no-wait', name: 'No Wait' }),
                createTrack({ id: 'track-oops', name: 'Oops' }),
            ],
        };
        const result = bridgeGroundedLlmToolCalls({
            calls,
            prompt,
            context: namedContext,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toHaveLength(1);
    });

    it.each([
        [
            'turn Vocals down 2 dB, actually, no',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
        ],
        [
            'turn Vocals down 2 dB, thanks a lot, forget that',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
        ],
        [
            'mute Snare and turn Vocals down 2 dB, thanks a lot, forget that',
            [
                { name: 'muteTrack', arguments: { trackId: 'track-snare', muted: true } },
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
            ],
        ],
    ] as const)('grounds nothing for gapped-intent retraction %j', (prompt, calls) => {
        const result = bridgeGroundedLlmToolCalls({
            calls,
            prompt,
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
    });

    it('grounds nothing for gapped send retraction "lower Vocals send to Reverb by 2 dB - forget that"', () => {
        const sendContext: ProjectContext = {
            ...context,
            tracks: [
                ...context.tracks.map((track) => {
                    if (track.id === 'track-vocals') {
                        return { ...track, sends: [{ busId: 'track-reverb', level: 0.5, preFader: false }] };
                    }
                    return track;
                }),
                { ...createTrack({ id: 'track-reverb', name: 'Reverb' }), kind: 'bus' },
            ],
        };
        const result = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'setSend', arguments: { trackId: 'track-vocals', busId: 'track-reverb', deltaDb: -2 } }],
            prompt: 'lower Vocals send to Reverb by 2 dB - forget that',
            context: sendContext,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
    });

    it.each([
        ['turn Vocals down 2 dB at bar 5', { trackId: 'track-vocals', deltaDb: -2 }],
        ['set Vocals volume to 75% at bar 5', { trackId: 'track-vocals', gain: 0.75 }],
    ] as const)('names "at bar 5" when refusing %j', (prompt, args) => {
        const result = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'setTrackGain', arguments: args }],
            prompt,
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: describeRangeRefusal('at bar 5') },
        ]);
    });

    it.each([
        ['turn Vocals down 2 dB, in the chorus alone', 'in the chorus alone'],
        ['turn Vocals down 2 dB, over 4 bars as is', 'over 4 bars as is'],
        ['turn Vocals down 2 dB, in the chorus as is', 'in the chorus as is'],
    ] as const)('refuses cut-off range with protection-closing wording in %j and names %j', (prompt, range) => {
        const result = ground(prompt, ['track-vocals']);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: describeRangeRefusal(range) }]);
    });

    it('grounds nothing for "mute Vocals - forget that please"', () => {
        const result = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'muteTrack', arguments: { trackId: 'track-vocals', muted: true } }],
            prompt: 'mute Vocals - forget that please',
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
    });

    it('still grounds renaming a section to "Forget That" via renameSection newName', () => {
        const verseSection = { sectionId: 'sec-verse', name: 'Verse', startBeat: 0, endBeat: 16 };
        const sectionContext: ProjectContext = {
            ...context,
            sections: [{ id: 'sec-verse', name: 'Verse', startBeat: 0, endBeat: 16 }],
        };
        const result = bridgeGroundedLlmToolCalls({
            calls: [
                {
                    name: 'renameSection',
                    arguments: { startBeat: 0, endBeat: 16, name: 'Verse', newName: 'Forget That' },
                },
            ],
            prompt: 'rename section Verse from beat 0 to beat 16 to "Forget That"',
            context: sectionContext,
            markerSignatures: [],
            sectionSignatures: [verseSection],
        });

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'renameSection', payload: { sectionId: 'sec-verse', name: 'Forget That' } },
        ]);
    });

    it.each([
        'set Vocals volume to 75% - in the chorus',
        'set Vocals volume to 75% in the chorus',
        'set the volume to 75% on Vocals from bar 5',
        'set Vocals volume to 75% in the chorus alone',
        'set Vocals volume to 75% over 4 bars as is',
    ])('refuses non-dB track gain with inline range in %j', (prompt) => {
        const result = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.75 } }],
            prompt,
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
        expect(result.rejections[0]?.reason).toContain('limits it to part of the song');
    });

    it('refuses non-dB track gain with negated section range in "set Vocals volume to 75% in the chorus not the verse"', () => {
        const result = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.75 } }],
            prompt: 'set Vocals volume to 75% in the chorus not the verse',
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
    });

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

    it.each([
        [
            'set Vocals pan to 20% left - forget that',
            [{ name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: -20 } }],
        ],
        [
            'set Vocals pan to 20% left, actually, no',
            [{ name: 'setTrackPan', arguments: { trackId: 'track-vocals', pan: -20 } }],
        ],
        [
            'set Vocals gain to 80%, actually, no',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.8 } }],
        ],
        [
            'set Vocals volume to 75%, thanks a lot, forget that',
            [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.75 } }],
        ],
    ] as const)('grounds nothing for retracted generic-verb request %j', (prompt, calls) => {
        const result = bridgeGroundedLlmToolCalls({
            calls,
            prompt,
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions).toEqual([]);
    });

    describe('when an unrelated track shares a song-section noun', () => {
        const chorusTrackContext: ProjectContext = {
            ...context,
            tracks: [...context.tracks, createTrack({ id: 'track-chorus', name: 'Chorus' })],
        };

        it.each([
            [
                'turn Vocals down 2 dB, in the chorus',
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
            ],
            [
                'turn Vocals down 2 dB in the chorus',
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
            ],
            [
                'set Vocals volume to 75% in the chorus',
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.75 } },
            ],
        ] as const)('refuses %j and names the range even beside a track named Chorus', (prompt, call) => {
            const result = bridgeGroundedLlmToolCalls({
                calls: [call],
                prompt,
                context: chorusTrackContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: describeRangeRefusal('in the chorus') },
            ]);
        });

        it('refuses "turn Vocals down 2 dB, throughout the chorus as is" even beside a track named Chorus', () => {
            const result = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
                prompt: 'turn Vocals down 2 dB, throughout the chorus as is',
                context: chorusTrackContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: describeRangeRefusal('throughout the chorus as is') },
            ]);
        });

        it.each([
            'turn Vocals down 2 dB, only in the chorus as is',
            'turn Vocals down 2 dB, in the chorus with Snare as is',
            'turn Vocals down 2 dB, leave Snare alone in the chorus',
        ])('refuses %j when a qualifier surrounds or leaves a protection closer unclosed', (prompt) => {
            const range = prompt.replace(/^turn Vocals down 2 dB,\s*/u, '');
            const result = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
                prompt,
                context: chorusTrackContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: describeRangeRefusal(range) },
            ]);
        });

        it.each([
            ['turn Chorus down 2 dB', { name: 'setTrackGain', arguments: { trackId: 'track-chorus', deltaDb: -2 } }],
            ['set Chorus volume to 75%', { name: 'setTrackGain', arguments: { trackId: 'track-chorus', gain: 0.75 } }],
            [
                'set volume for the Chorus to 75%',
                { name: 'setTrackGain', arguments: { trackId: 'track-chorus', gain: 0.75 } },
            ],
        ] as const)('still grounds targeting the Chorus track in %j', (prompt, call) => {
            const result = bridgeGroundedLlmToolCalls({
                calls: [call],
                prompt,
                context: chorusTrackContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        });
    });

    describe('batch-wide statedNames masking across sibling calls', () => {
        it.each([
            [
                'turn Vocals down 2 dB and create a "Forget That" bus',
                [
                    { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
                    { name: 'createBus', arguments: { name: 'Forget That' } },
                ],
            ],
            [
                'turn Vocals down 2 dB and add an "Oops" audio track',
                [
                    { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
                    { name: 'addTrack', arguments: { name: 'Oops', kind: 'audio' } },
                ],
            ],
        ] as const)('still grounds sibling calls alongside a cue-named creation in %j', (prompt, calls) => {
            const result = bridgeGroundedLlmToolCalls({
                calls,
                prompt,
                context,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(2);
        });

        it('cancels only the nearest preceding action when the cue-named batch ends with a standalone retraction', () => {
            const single = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'createBus', arguments: { name: 'Forget That' } }],
                prompt: 'create a "Forget That" bus - forget that',
                context,
                markerSignatures: [],
                sectionSignatures: [],
            });
            const both = bridgeGroundedLlmToolCalls({
                calls: [
                    { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
                    { name: 'createBus', arguments: { name: 'Forget That' } },
                ],
                prompt: 'turn Vocals down 2 dB and create a "Forget That" bus - forget that',
                context,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(single.actions).toEqual([]);
            expect(both.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: 'track-vocals', deltaDb: -2 } }]);
        });

        it('masks both quoted and unquoted prefixed cue-named creations in one batch', () => {
            const grounded = bridgeGroundedLlmToolCalls({
                calls: [
                    { name: 'addTrack', arguments: { name: 'Forget That', kind: 'audio' } },
                    { name: 'createBus', arguments: { name: 'Forget That' } },
                ],
                prompt: 'add an audio track named "Forget That" and create a bus named Forget That',
                context,
                markerSignatures: [],
                sectionSignatures: [],
            });
            const retracted = bridgeGroundedLlmToolCalls({
                calls: [
                    { name: 'addTrack', arguments: { name: 'Forget That', kind: 'audio' } },
                    { name: 'createBus', arguments: { name: 'Forget That' } },
                ],
                prompt: 'add an audio track named "Forget That" and create a bus named Forget That - forget that',
                context,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(grounded.rejections).toEqual([]);
            expect(grounded.actions).toHaveLength(2);
            expect(retracted.actions).toEqual([
                { type: 'addTrack', payload: { name: 'Forget That', kind: 'audio', select: false } },
            ]);
        });
    });

    describe('shared track and section names across non-in prepositions', () => {
        const kickInSectionContext: ProjectContext = {
            ...context,
            sections: [{ id: 'section-kick-in', name: 'Kick-In', startBeat: 32, endBeat: 48 }],
        };

        it.each([
            'turn Vocals down 2 dB, over Kick-In',
            'turn Vocals down 2 dB over Kick-In',
            'turn Vocals down 2 dB, through Kick-In as is',
            'turn Vocals down 2 dB, only in Kick-In as is',
        ])('refuses %j and names the range once a section shares the Kick-In track name', (prompt) => {
            const range = prompt.replace(/^turn Vocals down 2 dB(?:,\s*|\s+)/u, '');
            const result = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
                prompt,
                context: kickInSectionContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: describeRangeRefusal(range) },
            ]);
        });

        it('keeps "turn Vocals down 2 dB, over Kick-In" grounded when no section carries that name', () => {
            const result = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } }],
                prompt: 'turn Vocals down 2 dB, over Kick-In',
                context,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        });

        it('still grounds targeting the Kick-In track while the Kick-In section is present', () => {
            const result = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-kick-in', deltaDb: -2 } }],
                prompt: 'turn Kick-In down 2 dB',
                context: kickInSectionContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        });
    });

    describe('unmasked section and stretch names overlapping level words', () => {
        const dropSectionContext: ProjectContext = {
            ...context,
            sections: [
                { id: 'section-turn-down', name: 'Turn Down', startBeat: 0, endBeat: 16 },
                { id: 'section-drop', name: 'Drop', startBeat: 32, endBeat: 48 },
                { id: 'section-build-up', name: 'Build Up', startBeat: 16, endBeat: 32 },
            ],
        };

        it.each([
            [
                'turn Vocals down 2 dB, over Turn Down',
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
                'over Turn Down',
            ],
            [
                'turn Vocals down 2 dB, over Drop',
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
                'over Drop',
            ],
            [
                'turn Vocals down 2 dB over Drop',
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
                'over Drop',
            ],
            [
                'set Vocals volume to 75%, over Drop',
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.75 } },
                'over Drop',
            ],
            [
                'turn Vocals down 2 dB, over Build Up',
                { name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: -2 } },
                'over Build Up',
            ],
        ] as const)('refuses %j and names %j when an unmasked stretch overlaps level words', (prompt, call, range) => {
            const result = bridgeGroundedLlmToolCalls({
                calls: [call],
                prompt,
                context: dropSectionContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: describeRangeRefusal(range) },
            ]);
        });

        it.each(['turn Vocals down 2 dB', 'turn Vocals up 2 dB'])(
            'still grounds %j as a level verb beside Turn Down, Drop, and Build Up sections',
            (prompt) => {
                const deltaDb = prompt.includes('down') ? -2 : 2;
                const result = bridgeGroundedLlmToolCalls({
                    calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb } }],
                    prompt,
                    context: dropSectionContext,
                    markerSignatures: [],
                    sectionSignatures: [],
                });

                expect(result.rejections).toEqual([]);
                expect(result.actions).toHaveLength(1);
            }
        );
    });

    describe('coordinated track-list level scopes with trailing qualifiers or ranges', () => {
        const dualContext: ProjectContext = {
            ...context,
            tracks: [...context.tracks, createTrack({ id: 'track-chorus', name: 'Chorus' })],
            sections: [
                { id: 'section-chorus', name: 'Chorus', startBeat: 16, endBeat: 32 },
                { id: 'section-kick-in', name: 'Kick-In', startBeat: 32, endBeat: 48 },
                { id: 'section-drop', name: 'Drop', startBeat: 48, endBeat: 64 },
            ],
        };
        const sectionOnlyContext: ProjectContext = {
            ...context,
            sections: dualContext.sections,
        };

        it('pops coordinated level scope and names "over Kick-In" when a Kick-In section exists', () => {
            const refused = bridgeGroundedLlmToolCalls({
                calls: BOTH.map((trackId) => ({ name: 'setTrackGain', arguments: { trackId, deltaDb: -2 } })),
                prompt: 'turn Vocals and Snare down 2 dB, over Kick-In',
                context: dualContext,
                markerSignatures: [],
                sectionSignatures: [],
            });
            const grounded = bridgeGroundedLlmToolCalls({
                calls: BOTH.map((trackId) => ({ name: 'setTrackGain', arguments: { trackId, deltaDb: -2 } })),
                prompt: 'turn Vocals and Snare down 2 dB, over Kick-In',
                context,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(refused.actions).toEqual([]);
            expect(refused.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: describeRangeRefusal('over Kick-In') },
                { index: 1, name: 'setTrackGain', reason: describeRangeRefusal('over Kick-In') },
            ]);
            expect(grounded.rejections).toEqual([]);
            expect(grounded.actions).toHaveLength(2);
        });

        it.each([
            ['turn Vocals and Snare down 2 dB, in the chorus', 'in the chorus'],
            ['turn Vocals and Snare down 2 dB, please, in the chorus', 'in the chorus'],
        ] as const)('pops coordinated level scope and names %j for %j', (prompt, range) => {
            for (const testContext of [dualContext, context]) {
                const result = bridgeGroundedLlmToolCalls({
                    calls: BOTH.map((trackId) => ({ name: 'setTrackGain', arguments: { trackId, deltaDb: -2 } })),
                    prompt,
                    context: testContext,
                    markerSignatures: [],
                    sectionSignatures: [],
                });

                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([
                    { index: 0, name: 'setTrackGain', reason: describeRangeRefusal(range) },
                    { index: 1, name: 'setTrackGain', reason: describeRangeRefusal(range) },
                ]);
            }
        });

        it.each([
            ['lower the volume of Vocals and Snare by 2 dB in the chorus', 'in the chorus'],
            ['turn Vocals and Snare down 2 dB over Drop', 'over Drop'],
            ['turn Vocals and Snare down 2 dB, over Drop', 'over Drop'],
        ] as const)('names inline or dropped coordinated range %j for %j', (prompt, range) => {
            const result = bridgeGroundedLlmToolCalls({
                calls: BOTH.map((trackId) => ({ name: 'setTrackGain', arguments: { trackId, deltaDb: -2 } })),
                prompt,
                context: sectionOnlyContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: describeRangeRefusal(range) },
                { index: 1, name: 'setTrackGain', reason: describeRangeRefusal(range) },
            ]);
        });

        it('pops coordinated level scope with the generic reason for "turn Vocals and Snare down 2 dB, only for now"', () => {
            const result = bridgeGroundedLlmToolCalls({
                calls: BOTH.map((trackId) => ({ name: 'setTrackGain', arguments: { trackId, deltaDb: -2 } })),
                prompt: 'turn Vocals and Snare down 2 dB, only for now',
                context: dualContext,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.actions).toEqual([]);
            expect(result.rejections).toEqual([
                { index: 0, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
                { index: 1, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
            ]);
        });
    });

    describe('creative whole-prompt scope with trailing retraction cues', () => {
        const catalog = getExecutableAppActionGroundingCatalog();
        const groundingRules = getExecutableAppActionGroundingRules('setTrackGain');
        if (groundingRules === null) {
            throw new Error('Missing setTrackGain grounding rules');
        }

        it.each([
            'warm up Vocals - oops',
            'warm up Vocals - just kidding',
            'warm up Vocals - no wait',
            'warm up Vocals - no wait please',
        ])('refuses creative whole-prompt scope for %j', (prompt) => {
            expect(
                refusesCreativeWholePromptScope({
                    actionName: 'setTrackGain',
                    catalog,
                    context,
                    groundingRules,
                    plannedActionNames: ['setTrackGain'],
                    prompt,
                    statedNames: [],
                })
            ).toBe(true);
        });

        it('keeps creative whole-prompt scope when a correction is followed by an edit', () => {
            expect(
                refusesCreativeWholePromptScope({
                    actionName: 'setTrackGain',
                    catalog,
                    context,
                    groundingRules,
                    plannedActionNames: ['setTrackGain'],
                    prompt: 'warm up Vocals - no wait, make it brighter',
                    statedNames: [],
                })
            ).toBe(false);
        });
    });

    describe('a negated "make it" with a complement is a limit beside the request, not a withdrawal', () => {
        const catalog = getExecutableAppActionGroundingCatalog();
        const groundingRules = getExecutableAppActionGroundingRules('addDevice');
        if (groundingRules === null) {
            throw new Error('Missing addDevice grounding rules');
        }

        const refusesWholePrompt = (prompt: string): boolean =>
            refusesCreativeWholePromptScope({
                actionName: 'addDevice',
                catalog,
                context,
                groundingRules,
                plannedActionNames: ['addDevice'],
                prompt,
                statedNames: [],
            });

        it.each([
            "make it warm, don't make it louder",
            "make it warm, don't make it any louder",
            "make it warm, don't make it any more aggressive",
            "make it warm, don't make it sound muddy",
            "make it warm but don't make it too warm",
            "make it warm, don't make it that warm",
            "make it warm, don't make it any brighter",
            "make it brighter but don't make it harsh",
            "don't make it any louder but make it punchier",
            "make it less harsh, don't make it harsh",
            "it's too muddy, make it clearer, don't make it muddier",
        ])('lets the whole request stand as scope for %j', (prompt) => {
            expect(refusesWholePrompt(prompt)).toBe(false);
        });

        it.each([
            "make it warm, don't make it",
            "make it warm, actually don't make it",
            "make it warm, don't make it now",
            "make it warm, don't make it yet",
            "make it warm, don't make it after all",
            "make it warm, don't make it please",
            "make it warm, don't make it anymore",
            "make it warm, don't make it any more",
            "make it warm, don't make it any longer",
            "make it warm, don't make it at all",
            "make it warm, don't make it then",
            "make it warm, don't make it happen",
            "make it warm, don't make it like that",
            "make it warm, don't make it that way",
            "make it warm, don't make it, louder is fine",
            "make it warm, actually don't make it warm",
            "make it warm, don't make it warmer",
            "make it louder. No, don't make it louder",
            "make it warm. No, don't do it",
            "make it warm, don't change it louder",
            "don't make it louder",
            "please don't make it harsh",
            "don't make it louder and don't make it harsh",
            "don't make it louder, don't make the drums louder",
            "don't make it louder, leave the Snare alone",
        ])('still refuses the whole request as scope for %j', (prompt) => {
            expect(refusesWholePrompt(prompt)).toBe(true);
        });

        it.each([
            "turn the vocals up 2 dB, don't make it muddy",
            'turn the vocals up 2 dB, don’t make it muddy',
            'turn the vocals up 2 dB, dont make it muddy',
            'turn the vocals up 2 dB, do not make it muddy',
        ])('grounds the level change of %j', (prompt) => {
            const result = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: 2 } }],
                prompt,
                context,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                { type: 'setTrackGain', payload: { trackId: 'track-vocals', deltaDb: 2 } },
            ]);
        });

        it.each([
            "turn the vocals up 2 dB, don't make it",
            "turn the vocals up 2 dB, don't make it now",
            'turn the vocals up 2 dB, do not make it',
            "don't make it louder",
            "don't make it muddy",
        ])('grounds no level change for %j', (prompt) => {
            const result = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', deltaDb: 2 } }],
                prompt,
                context,
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect(result.actions).toEqual([]);
        });
    });

    describe('unigram place-name words do not cause false-positive range refusals', () => {
        const placeContext: ProjectContext = {
            ...context,
            sections: [{ id: 'section-kick-in', name: 'Kick-In', startBeat: 16, endBeat: 32 }],
            markers: [
                { id: 'marker-wait-for-it', name: 'Wait For It', beat: 24 },
                { id: 'marker-too-loud', name: 'Too Loud', beat: 40 },
            ],
        };

        const volumeCases = [
            {
                prompt: 'set Vocals volume to 75% in the mix',
                args: { trackId: 'track-vocals', gain: 0.75 },
            },
            {
                prompt: 'set the volume for Vocals to 75%',
                args: { trackId: 'track-vocals', gain: 0.75 },
            },
            {
                prompt: 'turn Vocals down 2 dB, because it sits in the mix',
                args: { trackId: 'track-vocals', deltaDb: -2 },
            },
            {
                prompt: 'turn Vocals down 2 dB, because it is too loud',
                args: { trackId: 'track-vocals', deltaDb: -2 },
            },
            {
                prompt: 'turn Vocals down 2 dB in the mix',
                args: { trackId: 'track-vocals', deltaDb: -2 },
            },
            {
                prompt: 'turn the volume for Vocals down 2 dB',
                args: { trackId: 'track-vocals', deltaDb: -2 },
            },
        ];

        it.each(volumeCases)(
            'grounds global setTrackGain for $prompt alongside multi-word section/marker names',
            ({ prompt, args }) => {
                const result = bridgeGroundedLlmToolCalls({
                    calls: [{ name: 'setTrackGain', arguments: args }],
                    prompt,
                    context: placeContext,
                    markerSignatures: [],
                    sectionSignatures: [],
                });
                expect(result.actions).toEqual([{ type: 'setTrackGain', payload: args }]);
                expect(result.rejections).toEqual([]);
            }
        );

        it.each([
            {
                prompt: 'turn Vocals down 2 dB, Wait For It',
                args: { trackId: 'track-vocals', deltaDb: -2 },
                qualifier: 'Wait For It',
            },
            {
                prompt: 'set Vocals volume to 75% at Kick-In',
                args: { trackId: 'track-vocals', gain: 0.75 },
                qualifier: 'at Kick-In',
            },
        ])(
            'still refuses range-limited setTrackGain for $prompt and names the range',
            ({ prompt, args, qualifier }) => {
                const result = bridgeGroundedLlmToolCalls({
                    calls: [{ name: 'setTrackGain', arguments: args }],
                    prompt,
                    context: placeContext,
                    markerSignatures: [],
                    sectionSignatures: [],
                });
                expect(result.actions).toEqual([]);
                expect(result.rejections).toEqual([
                    { index: 0, name: 'setTrackGain', reason: describeRangeRefusal(qualifier) },
                ]);
            }
        );
    });

    describe('pre-verb softeners on non-dB levels and cue-named devices, sections, and markers', () => {
        it.each(['set Vocals volume just to 75%', 'set Vocals volume to simply 75%'])(
            'grounds non-dB level request %j',
            (prompt) => {
                const result = bridgeGroundedLlmToolCalls({
                    calls: [{ name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.75 } }],
                    prompt,
                    context,
                    markerSignatures: [],
                    sectionSignatures: [],
                });
                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([
                    { type: 'setTrackGain', payload: { trackId: 'track-vocals', gain: 0.75 } },
                ]);
            }
        );

        it('grounds commands targeting a cue-named section while still cancelling trailing retractions', () => {
            const forgetSection = { sectionId: 'sec-forget', name: 'Forget That', startBeat: 16, endBeat: 32 };
            const sectionContext: ProjectContext = {
                ...context,
                sections: [{ id: 'sec-forget', name: 'Forget That', startBeat: 16, endBeat: 32 }],
            };

            const grounded = bridgeGroundedLlmToolCalls({
                calls: [
                    {
                        name: 'automateParameterRange',
                        arguments: {
                            trackId: 'track-vocals',
                            parameterId: 'gain',
                            range: { section: 'Forget That' },
                            deltaDb: -6,
                        },
                    },
                ],
                prompt: 'automate Vocals gain down 6 dB in Forget That',
                context: sectionContext,
                markerSignatures: [],
                sectionSignatures: [forgetSection],
            });
            expect(grounded.rejections).toEqual([]);
            expect(grounded.actions).toHaveLength(1);

            const retracted = bridgeGroundedLlmToolCalls({
                calls: [
                    {
                        name: 'automateParameterRange',
                        arguments: {
                            trackId: 'track-vocals',
                            parameterId: 'gain',
                            range: { section: 'Forget That' },
                            deltaDb: -6,
                        },
                    },
                ],
                prompt: 'automate Vocals gain down 6 dB in Forget That, forget that',
                context: sectionContext,
                markerSignatures: [],
                sectionSignatures: [forgetSection],
            });
            expect(retracted.actions).toEqual([]);
        });

        it('grounds removing a cue-named marker', () => {
            const neverMindMarker = { markerId: 'marker-never-mind', beat: 4, name: 'Never Mind' };
            const markerContext: ProjectContext = {
                ...context,
                markers: [{ id: 'marker-never-mind', name: 'Never Mind', beat: 4 }],
            };

            const result = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'removeMarker', arguments: { beat: 4, name: 'Never Mind' } }],
                prompt: 'remove the marker Never Mind at beat 4',
                context: markerContext,
                markerSignatures: [neverMindMarker],
                sectionSignatures: [],
            });
            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([{ type: 'removeMarker', payload: { markerId: 'marker-never-mind' } }]);
        });

        it('grounds bypassing a cue-named device while still cancelling a trailing retraction', () => {
            const cueDeviceContext: ProjectContext = {
                ...context,
                tracks: context.tracks.map((track) => {
                    if (track.id !== 'track-vocals') {
                        return track;
                    }
                    return {
                        ...track,
                        deviceCount: 2,
                        devices: [
                            {
                                id: 'dev-no-wait',
                                type: 'delay',
                                name: 'No Wait',
                                bypassed: false,
                                parameters: [],
                            },
                            {
                                id: 'dev-oops',
                                type: 'eq',
                                name: 'Oops',
                                bypassed: false,
                                parameters: [],
                            },
                        ],
                    };
                }),
            };

            const noWaitResult = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'bypassDevice', arguments: { deviceId: 'dev-no-wait', bypassed: true } }],
                prompt: 'bypass No Wait on Vocals',
                context: cueDeviceContext,
                markerSignatures: [],
                sectionSignatures: [],
            });
            expect(noWaitResult.rejections).toEqual([]);
            expect(noWaitResult.actions).toEqual([
                { type: 'bypassDevice', payload: { deviceId: 'dev-no-wait', bypassed: true } },
            ]);

            const oopsResult = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'bypassDevice', arguments: { deviceId: 'dev-oops', bypassed: true } }],
                prompt: 'bypass Oops on Vocals',
                context: cueDeviceContext,
                markerSignatures: [],
                sectionSignatures: [],
            });
            expect(oopsResult.rejections).toEqual([]);
            expect(oopsResult.actions).toEqual([
                { type: 'bypassDevice', payload: { deviceId: 'dev-oops', bypassed: true } },
            ]);

            const cancelledResult = bridgeGroundedLlmToolCalls({
                calls: [{ name: 'bypassDevice', arguments: { deviceId: 'dev-oops', bypassed: true } }],
                prompt: 'bypass Oops on Vocals - no wait',
                context: cueDeviceContext,
                markerSignatures: [],
                sectionSignatures: [],
            });
            expect(cancelledResult.actions).toEqual([]);
        });
    });
});
