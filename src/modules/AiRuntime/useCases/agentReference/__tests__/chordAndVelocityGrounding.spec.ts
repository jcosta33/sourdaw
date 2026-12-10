import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextClip, type ProjectContextTrack } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';

const song: ProjectContextClip = {
    id: 'clip-song',
    name: 'Song',
    type: 'midi',
    startBeat: 0,
    endBeat: 64,
    gain: 1,
    locked: false,
    noteCount: 4,
};

const lead: ProjectContextTrack = {
    id: 'track-lead',
    name: 'Lead',
    kind: 'midi',
    muted: false,
    soloed: false,
    soloSafe: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    automationMode: 'read',
    outputId: 'master',
    clipCount: 1,
    deviceCount: 0,
    clips: [song],
    devices: [],
    sends: [],
};

const context: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 0,
    metronomeEnabled: false,
    metronomeVolume: 0,
    masterGain: 1,
    tracks: [lead],
    selectedTrackId: 'track-lead',
    selectedClipId: 'clip-song',
    selectedClipIds: ['clip-song'],
    activeView: 'arrange',
    playheadPosition: 0,
};

function ground(name: string, args: Record<string, unknown>, prompt: string, projectContext = context) {
    return bridgeGroundedLlmToolCalls({
        calls: [{ name, arguments: args }],
        prompt,
        context: projectContext,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

const fourFourWithoutChanges: ProjectContext = { ...context, timeSignatureChanges: [] };
const sixEightWithoutChanges: ProjectContext = { ...context, timeSignature: [6, 8], timeSignatureChanges: [] };
const meterChangeBeforeBeatFour: ProjectContext = {
    ...context,
    timeSignatureChanges: [{ beat: 2, numerator: 3, denominator: 4 }],
};

describe('chord names grounded in the request', () => {
    const F_MINOR = 'add a chord at beat 8, F minor';

    it('grounds the root and quality the request states', () => {
        const result = ground('addChordEvent', { beat: 8, root: 5, quality: 'minor' }, F_MINOR);

        expect(result.rejections.map((rejection) => rejection.reason)).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'addChordEvent', payload: { beat: 8, root: 5, quality: 'minor' } },
        ]);
    });

    it.each([
        ['a root that contradicts the request', 'root', { beat: 8, root: 0, quality: 'minor' }, F_MINOR],
        ['a quality that contradicts the request', 'quality', { beat: 8, root: 5, quality: 'major' }, F_MINOR],
        ['both, as the C major the model defaults to', 'root', { beat: 8, root: 0, quality: 'major' }, F_MINOR],
        [
            'a root the request leaves unstated',
            'root',
            { beat: 8, root: 0, quality: 'minor' },
            'add a chord at beat 8, minor',
        ],
        [
            'a quality the request leaves unstated',
            'quality',
            { beat: 8, root: 5, quality: 'major' },
            'add a chord at beat 8, F',
        ],
    ])('refuses %s', (_label, argument, args, prompt) => {
        const result = ground('addChordEvent', args, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections.map((rejection) => rejection.reason).join(' ')).toContain(argument);
    });

    describe('a quoted name', () => {
        const base = { beat: 8, root: 0, quality: 'minor' };

        it('never grounds a root', () => {
            const result = ground('addChordEvent', base, 'add a chord at beat 8, minor, on "Keys C"');

            expect(result.actions).toEqual([]);
            expect(result.rejections.map((rejection) => rejection.reason).join(' ')).toContain('root');
        });

        it('never grounds a quality', () => {
            const result = ground(
                'addChordEvent',
                { beat: 8, root: 0, quality: 'major' },
                'add a chord at beat 8, C, on "Major Keys"'
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections.map((rejection) => rejection.reason).join(' ')).toContain('quality');
        });

        it('still grounds a root stated outside the quotes', () => {
            const result = ground('addChordEvent', base, 'add a chord at beat 8, C minor, on "Keys"');

            expect(result.rejections.map((rejection) => rejection.reason)).toEqual([]);
            expect(result.actions).toMatchObject([{ type: 'addChordEvent', payload: base }]);
        });
    });

    describe('two chords in one request', () => {
        const JOINED = 'add a chord at beat 8, F minor, and a chord at beat 12, C major';

        it('refuses a root taken from the second chord', () => {
            const result = ground('addChordEvent', { beat: 8, root: 0, quality: 'minor' }, JOINED);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map((rejection) => rejection.reason).join(' ')).toContain('root');
        });

        it('grounds the first chord in its own name', () => {
            const result = ground('addChordEvent', { beat: 8, root: 5, quality: 'minor' }, JOINED);

            expect(result.rejections.map((rejection) => rejection.reason)).toEqual([]);
            expect(result.actions).toMatchObject([
                { type: 'addChordEvent', payload: { beat: 8, root: 5, quality: 'minor' } },
            ]);
        });
    });

    it.each([
        ['C# major', 'add a chord at beat 8, C# major', 1, 'major'],
        ['D flat minor', 'add a chord at beat 8, D flat minor', 1, 'minor'],
        ['Bb major', 'add a chord at beat 8, Bb major', 10, 'major'],
        ['A minor', 'add a chord at beat 8, A minor', 9, 'minor'],
        ['an F minor 7', 'add a chord at beat 8, F minor 7', 5, 'min7'],
        ['a G sus4', 'add a chord at beat 8, G sus4', 7, 'sus4'],
        ['an E diminished', 'add a chord at beat 8, E diminished', 4, 'dim'],
    ])('grounds %s', (_label, prompt, root, quality) => {
        const result = ground('addChordEvent', { beat: 8, root, quality }, prompt);

        expect(result.rejections.map((rejection) => rejection.reason)).toEqual([]);
        expect(result.actions).toMatchObject([{ type: 'addChordEvent', payload: { beat: 8, root, quality } }]);
    });

    describe('duration', () => {
        const C_MAJOR = 'add a chord at beat 8, C major';
        const base = { beat: 8, root: 0, quality: 'major' };

        it.each([
            ['a stated length', { duration: 2 }, `${C_MAJOR}, 2 beats long`],
            ['a length stated after "for"', { duration: 2 }, `${C_MAJOR} for 2 beats`],
            ['a length stated after "lasting"', { duration: 2 }, `${C_MAJOR} lasting 2 beats`],
            ['an omitted duration when no length is stated', {}, C_MAJOR],
        ])('grounds %s', (_label, extra, prompt) => {
            const result = ground('addChordEvent', { ...base, ...extra }, prompt);

            expect(result.rejections.map((rejection) => rejection.reason)).toEqual([]);
            expect(result.actions).toMatchObject([{ type: 'addChordEvent', payload: { ...base, ...extra } }]);
        });

        it.each([
            ['a duration that contradicts the stated length', { duration: 16 }, `${C_MAJOR}, 2 beats long`],
            ['a duration the request leaves unstated', { duration: 16 }, C_MAJOR],
            ['the beat figure read as a duration', { duration: 8 }, C_MAJOR],
            ['a duration for a beat count that is not bound as a length', { duration: 2 }, `${C_MAJOR}, 2 beats`],
            ['an omitted duration when the stated length is not bound', {}, `${C_MAJOR}, 2 beats`],
        ])('refuses %s', (_label, extra, prompt) => {
            const result = ground('addChordEvent', { ...base, ...extra }, prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map((rejection) => rejection.reason).join(' ')).toContain('duration');
        });
    });

    it('refuses the plain minor when the request states a minor seventh', () => {
        const result = ground(
            'addChordEvent',
            { beat: 8, root: 5, quality: 'minor' },
            'add a chord at beat 8, F minor 7'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections.map((rejection) => rejection.reason).join(' ')).toContain('quality');
    });

    it('does not read the article "a" or the unit dB as a note name', () => {
        const result = ground(
            'addChordEvent',
            { beat: 8, root: 9, quality: 'minor' },
            'add a minor chord at beat 8 at -6 dB'
        );

        expect(result.actions).toEqual([]);
    });
});

describe('velocity figures grounded in the request', () => {
    const SCALE = 'apply velocity curve expand to the selected clip';

    it('grounds the bounds the request states and accepts omitted bounds', () => {
        const stated = ground(
            'scaleVelocities',
            { clipId: 'clip-song', curve: 'expand', minVelocity: 40, maxVelocity: 100 },
            `${SCALE} from 40 to 100`
        );
        expect(stated.rejections.map((rejection) => rejection.reason)).toEqual([]);
        expect(stated.actions).toMatchObject([
            { type: 'scaleVelocities', payload: { minVelocity: 40, maxVelocity: 100 } },
        ]);

        const omitted = ground('scaleVelocities', { clipId: 'clip-song', curve: 'expand' }, SCALE);
        expect(omitted.rejections.map((rejection) => rejection.reason)).toEqual([]);
        expect(omitted.actions).toHaveLength(1);
    });

    it.each([
        ['a minimum that contradicts the request', { minVelocity: 20, maxVelocity: 100 }, `${SCALE} from 40 to 100`],
        ['a maximum that contradicts the request', { minVelocity: 40, maxVelocity: 90 }, `${SCALE} from 40 to 100`],
        ['a minimum the request leaves unstated', { minVelocity: 30 }, SCALE],
        ['a maximum the request leaves unstated', { maxVelocity: 110 }, SCALE],
        ['omitted bounds when the request states figures no bound can bind', {}, `${SCALE} between 40 and 100`],
        [
            'a maximum read from a figure in another unit',
            { minVelocity: 40, maxVelocity: 100 },
            `${SCALE} from 40 to 100 ms`,
        ],
    ])('refuses %s', (_label, bounds, prompt) => {
        const result = ground('scaleVelocities', { clipId: 'clip-song', curve: 'expand', ...bounds }, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });

    // The one figure the request states is also the timing amount: `amount` reads a lone figure.
    it('grounds a velocity amount the request states and accepts it omitted', () => {
        const stated = ground(
            'humanizeNotes',
            { clipId: 'clip-song', amount: 0.1, velocityAmount: 0.1 },
            'humanize notes of the selected clip velocity 10%'
        );
        expect(stated.rejections.map((rejection) => rejection.reason)).toEqual([]);
        expect(stated.actions).toMatchObject([
            { type: 'humanizeNotes', payload: { amount: 0.1, velocityAmount: 0.1 } },
        ]);

        const omitted = ground(
            'humanizeNotes',
            { clipId: 'clip-song', amount: 0.3 },
            'humanize notes of the selected clip by 30%'
        );
        expect(omitted.rejections.map((rejection) => rejection.reason)).toEqual([]);
        expect(omitted.actions).toHaveLength(1);
    });

    it.each([
        [
            'a velocity amount that contradicts the request',
            { amount: 0.1, velocityAmount: 0.5 },
            'humanize notes of the selected clip velocity 10%',
        ],
        [
            'a velocity amount the request leaves unstated',
            { amount: 0.3, velocityAmount: 0.8 },
            'humanize notes of the selected clip by 30%',
        ],
        [
            'an omitted velocity amount when the request states alternative figures',
            { amount: 0.3 },
            'humanize notes of the selected clip by 30% or 40%',
        ],
    ])('refuses %s', (_label, amounts, prompt) => {
        const result = ground('humanizeNotes', { clipId: 'clip-song', ...amounts }, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).not.toEqual([]);
    });
});

describe('count-in and pre-roll lengths grounded in the request', () => {
    it.each([
        ['setCountInBars', 'set the count-in to 2 bars'],
        ['setPreRollBars', 'set the pre-roll to 2 bars'],
    ])('grounds %s for a length stated in bars', (name, prompt) => {
        const result = ground(name, { bars: 2 }, prompt);

        expect(result.rejections.map((rejection) => rejection.reason)).toEqual([]);
        expect(result.actions).toMatchObject([{ type: name, payload: { bars: 2 } }]);
    });

    it.each([
        ['setCountInBars', 'set the count-in to 2 beats'],
        ['setPreRollBars', 'set the pre-roll to 2 beats'],
    ])('refuses %s for a length stated in beats', (name, prompt) => {
        const result = ground(name, { bars: 2 }, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections.map((rejection) => rejection.reason).join(' ')).toContain('bars');
    });

    it('refuses a bare figure that names no unit', () => {
        const result = ground('setCountInBars', { bars: 2 }, 'set the count-in to 2');

        expect(result.actions).toEqual([]);
        expect(result.rejections.map((rejection) => rejection.reason).join(' ')).toContain('bars');
    });
});

describe("every stated quantity read once from the action's own clause", () => {
    const C_MAJOR_TWO_BARS = 'Add a C major chord at beat 4 lasting 2 bars.';

    function rejectionText(result: ReturnType<typeof ground>): string {
        return result.rejections.map((rejection) => rejection.reason).join(' ');
    }

    it.each([
        [
            'addChordEvent',
            { beat: 8, root: 0, quality: 'major' },
            'add a chord at beat 8, F minor',
            context,
            'root',
            '',
        ],
        [
            'addChordEvent',
            { beat: 8, root: 0, quality: 'major', duration: 16 },
            'add a chord at beat 8, C major, two beats long',
            context,
            'duration',
            '',
        ],
        [
            'addChordEvent',
            { beat: 8, root: 0, quality: 'minor' },
            'add a chord at beat 8, minor, on "Keys C"',
            context,
            'root',
            '',
        ],
        ['setCountInBars', { bars: 2 }, 'set the count-in to 2 beats', context, 'bars', ''],
        ['setPreRollBars', { bars: 2 }, 'set the pre-roll to 2 beats', context, 'bars', ''],
        ['setCountInBars', { bars: 2 }, 'set the count-in to 2', context, 'bars', ''],
        [
            'addChordEvent',
            { beat: 8, root: 0, quality: 'minor' },
            'add a chord at beat 8, F minor, and a chord at beat 12, C major',
            context,
            'root',
            '',
        ],
        [
            'addChordEvent',
            { beat: 8, root: 0, quality: 'major', duration: 2 },
            'add a chord at beat 8, C major, 2 beats',
            context,
            'duration',
            '',
        ],
        [
            'addChordEvent',
            { beat: 8, root: 0, quality: 'major' },
            'add a chord at beat 8, C major, two beats long',
            context,
            'duration',
            'states a length',
        ],
        [
            'addChordEvent',
            { beat: 4, root: 0, quality: 'major' },
            C_MAJOR_TWO_BARS,
            meterChangeBeforeBeatFour,
            'duration',
            '2 bars',
        ],
        [
            'addChordEvent',
            { beat: 4, root: 2, quality: 'minor' },
            'Add a D major chord at beat 4, not the D minor from the verse.',
            context,
            'quality',
            '',
        ],
        [
            'addChordEvent',
            { beat: 8, root: 7, quality: 'major' },
            'Add an F major chord at beat 8 over the G bass.',
            context,
            'root',
            '',
        ],
        [
            'addChordEvent',
            { beat: 4, root: 0, quality: 'major', duration: 8 },
            C_MAJOR_TWO_BARS,
            meterChangeBeforeBeatFour,
            'duration',
            '2 bars',
        ],
        [
            'addChordEvent',
            { beat: 4, root: 0, quality: 'major', duration: 8 },
            C_MAJOR_TWO_BARS,
            context,
            'duration',
            '2 bars',
        ],
        [
            'addChordEvent',
            { beat: 4, root: 0, quality: 'major' },
            C_MAJOR_TWO_BARS,
            fourFourWithoutChanges,
            'duration',
            'states a length',
        ],
    ])(
        'refuses %s %j for "%s", naming the refused argument',
        (name, args, prompt, projectContext, argument, reason) => {
            const result = ground(name, args, prompt, projectContext);

            expect(result.actions).toEqual([]);
            expect(rejectionText(result)).toContain(`Provider value ${argument} `);
            expect(rejectionText(result)).toContain(reason);
            for (const other of ['root', 'quality', 'duration', 'bars'].filter((name) => name !== argument)) {
                expect(rejectionText(result)).not.toContain(`Provider value ${other} `);
            }
        }
    );

    it.each([
        ['addChordEvent', [{ beat: 8, root: 5, quality: 'minor' }], 'add a chord at beat 8, F minor', context],
        [
            'addChordEvent',
            [{ beat: 8, root: 0, quality: 'major', duration: 2 }],
            'add a chord at beat 8, C major, 2 beats long',
            context,
        ],
        ['setCountInBars', [{ bars: 2 }], 'set the count-in to 2 bars', context],
        ['setPreRollBars', [{ bars: 2 }], 'set the pre-roll to 2 bars', context],
        [
            'addChordEvent',
            [
                { beat: 8, root: 5, quality: 'minor' },
                { beat: 12, root: 0, quality: 'major' },
            ],
            'add a chord at beat 8, F minor, and a chord at beat 12, C major',
            context,
        ],
        [
            'addChordEvent',
            [{ beat: 4, root: 0, quality: 'major', duration: 8 }],
            C_MAJOR_TWO_BARS,
            fourFourWithoutChanges,
        ],
        [
            'addChordEvent',
            [{ beat: 4, root: 0, quality: 'major', duration: 6 }],
            C_MAJOR_TWO_BARS,
            sixEightWithoutChanges,
        ],
    ])('admits %s %j for "%s"', (name, calls, prompt, projectContext) => {
        const result = bridgeGroundedLlmToolCalls({
            calls: calls.map((args) => ({ name, arguments: args })),
            prompt,
            context: projectContext,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.rejections.map((rejection) => rejection.reason)).toEqual([]);
        expect(result.actions).toMatchObject(calls.map((payload) => ({ type: name, payload })));
    });
});
