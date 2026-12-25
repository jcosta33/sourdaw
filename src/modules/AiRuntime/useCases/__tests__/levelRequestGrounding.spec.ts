import { describe, expect, it, vi } from 'vitest';

import { type ProjectContext } from '../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../agentReference/bridgeGroundedLlmToolCalls';

/**
 * A level request stated in decibels reaches the handler as decibels.
 *
 * Every acceptor on the provider path has to admit the form the request used —
 * the tool schema the planner is handed, the grounding rules that check its
 * answer against the words, and the strategy that builds the payload — and a
 * gap in any one of them sends the model back to arithmetic: "down 2 dB"
 * becomes a linear 0.63 the model computed from a fader curve it cannot see,
 * and nothing downstream can tell that guess from the request. These cases
 * therefore drive whole calls through the real planner path rather than
 * checking a handler that was never the narrow part.
 *
 * Both readings of a decibel figure are exercised on purpose: "to -6 dB" says
 * where the level lands, "down 2 dB" says how far it moves, and a path that
 * confuses them writes a level nobody asked for.
 */

const catalogReading = vi.hoisted(() => ({ catalogReads: 0, withholdsReferencedLevelPhrases: false }));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        getExecutableAppActionGroundingCatalog: () => {
            catalogReading.catalogReads += 1;
            const catalog = actual.getExecutableAppActionGroundingCatalog();
            if (!catalogReading.withholdsReferencedLevelPhrases) {
                return catalog;
            }
            return catalog.map((entry) => {
                if (entry.referencedLevelIntentPhrases === undefined) {
                    return entry;
                }
                return { ...entry, referencedLevelIntentPhrases: [] };
            });
        },
    };
});

type ProjectTrack = ProjectContext['tracks'][number];

/** The fader level a `setTrackGain` call states: a level it lands on or a move by a figure. */
type FaderLevel = { gainDb: number } | { deltaDb: number };

function createTrack({
    id,
    name,
    kind = 'audio',
    gain = 0.8,
    clips = [],
    sends = [],
}: {
    id: string;
    name: string;
    kind?: ProjectTrack['kind'];
    gain?: number;
    clips?: ProjectTrack['clips'];
    sends?: ProjectTrack['sends'];
}): ProjectTrack {
    return {
        id,
        name,
        kind,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain,
        pan: 0,
        automationMode: 'read',
        outputId: kind === 'master' ? 'hw_out' : 'master',
        clipCount: clips.length,
        deviceCount: 0,
        clips,
        devices: [],
        sends,
    };
}

const vocalTake: NonNullable<ProjectTrack['clips']>[number] = {
    id: 'clip-vocal-take',
    name: 'Vocal Take',
    type: 'audio',
    startBeat: 0,
    endBeat: 8,
    gain: 1,
    noteCount: 0,
};

const vocals = createTrack({ id: 'track-vocals', name: 'Vocals', clips: [vocalTake] });
const reverb = createTrack({ id: 'track-reverb', name: 'Reverb', kind: 'bus' });
const master = createTrack({ id: 'master', name: 'Master', kind: 'master' });

const projectContext: ProjectContext = {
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
    automationLanes: [
        {
            id: 'lane-vocal-gain',
            trackId: 'track-vocals',
            parameterId: 'gain',
            name: 'Gain',
            enabled: true,
            minValue: 0,
            maxValue: 1,
            points: [],
        },
    ],
    tracks: [vocals, reverb, master],
    selectedTrackId: 'track-vocals',
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

const contextWithSend: ProjectContext = {
    ...projectContext,
    tracks: [
        createTrack({
            id: vocals.id,
            name: vocals.name,
            clips: [vocalTake],
            sends: [{ busId: reverb.id, level: 0.5, preFader: false }],
        }),
        reverb,
        master,
    ],
};

function bridge(
    calls: Parameters<typeof bridgeGroundedLlmToolCalls>[0]['calls'],
    prompt: string,
    context: ProjectContext = projectContext
) {
    return bridgeGroundedLlmToolCalls({ calls, prompt, context, markerSignatures: [], sectionSignatures: [] });
}

describe('a level stated in decibels reaches the handler in decibels', () => {
    it('requires a VCA qualifier when a track and VCA share the requested level name', () => {
        const vcaStrings = createTrack({ id: 'vca-strings', name: 'Strings', kind: 'vca', gain: 0.75 });
        const context: ProjectContext = {
            ...projectContext,
            tracks: [{ ...vocals, name: 'Strings', vcaGroupId: 'vca-strings' }, vcaStrings, reverb, master],
        };
        const vcaCall = { name: 'setTrackGain', arguments: { trackId: 'vca-strings', gainDb: -6 } };
        expect(bridge([vcaCall], 'set Strings gain to -6 dB', context).actions).toEqual([]);
        const relativeCall = { name: 'setTrackGain', arguments: { trackId: 'vca-strings', deltaDb: -2 } };
        expect(bridge([relativeCall], 'set Strings gain down 2 dB', context).actions).toEqual([]);
        expect(bridge([relativeCall], 'set the Strings VCA gain down 2 dB', context).actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: 'vca-strings', deltaDb: -2 } },
        ]);
        expect(bridge([vcaCall], 'set the Strings VCA gain to -6 dB', context).actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: 'vca-strings', gainDb: -6 } },
        ]);
        expect(bridge([vcaCall], 'set vca-strings gain to -6 dB', context).actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: 'vca-strings', gainDb: -6 } },
        ]);
        expect(
            bridge(
                [{ name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } }],
                'set the Strings track gain to -6 dB',
                context
            ).actions
        ).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -6 } }]);
        const unique = { ...context, tracks: [vocals, vcaStrings, reverb, master] };
        expect(bridge([vcaCall], 'set Strings gain to -6 dB', unique).actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: 'vca-strings', gainDb: -6 } },
        ]);
        const label = {
            ...context,
            tracks: [
                { ...context.tracks[0]!, name: 'Strings VCA' },
                { ...vcaStrings, name: 'Strings VCA' },
                reverb,
                master,
            ],
        };
        expect(bridge([vcaCall], 'set Strings VCA gain to -6 dB', label).actions).toEqual([]);
    });

    it('grounds VCA and metronome decibel forms without accepting model-computed linear values', () => {
        const vcaDrums = createTrack({ id: 'vca-drums', name: 'Drum VCA', kind: 'vca', gain: 0.75 });
        const context: ProjectContext = {
            ...projectContext,
            tracks: [...projectContext.tracks, vcaDrums],
        };
        const vcaPrompt = 'set Drum VCA gain to -6 dB';
        const metroPrompt = 'turn the metronome volume down 2 dB';
        const vca = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: 'vca-drums', gainDb: -6 } }],
            vcaPrompt,
            context
        );
        const metro = bridge([{ name: 'setMetronomeVolume', arguments: { deltaDb: -2 } }], metroPrompt, context);
        expect(vca.actions, JSON.stringify(vca.rejections)).toEqual([
            { type: 'setTrackGain', payload: { trackId: 'vca-drums', gainDb: -6 } },
        ]);
        expect(metro.actions, JSON.stringify(metro.rejections)).toEqual([
            { type: 'setMetronomeVolume', payload: { deltaDb: -2 } },
        ]);
        const relativeVca = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: 'vca-drums', deltaDb: -2 } }],
            'set Drum VCA gain down 2 dB',
            context
        );
        const absoluteMetro = bridge(
            [{ name: 'setMetronomeVolume', arguments: { volumeDb: -6 } }],
            'set metronome volume to -6 dB',
            context
        );
        expect(relativeVca.actions, JSON.stringify(relativeVca.rejections)).toEqual([
            { type: 'setTrackGain', payload: { trackId: 'vca-drums', deltaDb: -2 } },
        ]);
        expect(absoluteMetro.actions, JSON.stringify(absoluteMetro.rejections)).toEqual([
            { type: 'setMetronomeVolume', payload: { volumeDb: -6 } },
        ]);
        expect(
            bridge([{ name: 'setTrackGain', arguments: { trackId: 'vca-drums', gain: 0.5 } }], vcaPrompt, context)
                .actions
        ).toEqual([]);
        const other = {
            ...context,
            tracks: [...context.tracks, createTrack({ id: 'vca-other', name: 'Other VCA', kind: 'vca', gain: 1 })],
        };
        expect(
            bridge([{ name: 'setTrackGain', arguments: { trackId: 'vca-other', gainDb: -6 } }], vcaPrompt, other)
                .actions
        ).toEqual([]);
        expect(
            bridge(
                [{ name: 'setTrackGain', arguments: { trackId: 'vca-drums', gainDb: -6 } }],
                `${vcaPrompt} and leave it unchanged`,
                context
            ).actions
        ).toEqual([]);
        expect(
            bridge([{ name: 'setMetronomeVolume', arguments: { volume: 0.4 } }], metroPrompt, context).actions
        ).toEqual([]);
    });

    it('grounds a downward change and refuses the other readings of the same figure', () => {
        const prompt = 'turn Vocals down 2 dB';

        const change = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -2 } }], prompt);
        const wrongDirection = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: 2 } }],
            prompt
        );
        const asDestination = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -2 } }], prompt);
        const asAmplitude = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } }], prompt);

        expect(change.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: -2 } }]);
        expect(wrongDirection.actions).toEqual([]);
        expect(asDestination.actions).toEqual([]);
        expect(asAmplitude.actions).toEqual([]);
        expect(asAmplitude.rejections[0]?.reason).toBe(
            'Provider value gain must use the decibel form the request states'
        );
    });

    it('grounds an upward change stated after the figure', () => {
        const prompt = 'make Vocals 3 dB louder';

        const louder = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: 3 } }], prompt);
        const quieter = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -3 } }], prompt);

        expect(louder.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: 3 } }]);
        expect(quieter.actions).toEqual([]);
    });

    it('reads the direction from the verb when the figure follows it bare', () => {
        const up = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: 2 } }],
            'raise Vocals 2dB'
        );
        const upBackwards = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -2 } }],
            'raise Vocals 2dB'
        );
        const down = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -2 } }],
            'lower Vocals 2dB'
        );

        expect(up.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: 2 } }]);
        expect(upBackwards.actions).toEqual([]);
        expect(down.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: -2 } }]);
    });

    it('refuses both readings when no word says which one the figure is', () => {
        const prompt = 'Vocals volume 2dB';

        const asChange = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: 2 } }], prompt);
        const asDestination = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: 2 } }], prompt);

        expect(asChange.actions).toEqual([]);
        expect(asDestination.actions).toEqual([]);
    });

    it('grounds a change the request signs itself', () => {
        const prompt = 'Vocals volume +3 dB';

        const up = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: 3 } }], prompt);
        const down = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -3 } }], prompt);

        expect(up.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: 3 } }]);
        expect(down.actions).toEqual([]);
    });

    it('grounds a fractional change stated with a connector', () => {
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: 1.5 } }],
            'raise Vocals by 1.5 dB'
        );

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: 1.5 } }]);
    });

    it('grounds the whole decibel fraction and refuses its numerator alone', () => {
        const prompt = 'lower Vocals by 1/2 dB';

        const fraction = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -0.5 } }], prompt);
        const numerator = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -1 } }], prompt);

        expect(fraction.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: -0.5 } }]);
        expect(numerator.actions).toEqual([]);
        expect(
            bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -1 } }], 'lower Vocals by 1/0 dB')
                .actions
        ).toEqual([]);
    });

    it('grounds a spaced decibel fraction as one complete figure', () => {
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -0.5 } }],
            'lower Vocals by 1 / 2 dB'
        );

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: -0.5 } }]);
    });

    it.each([
        ['a chained fraction', 'lower Vocals by 1/2/3 dB', -3],
        ['an incomplete denominator', 'lower Vocals by 1/ dB', -1],
        ['a signed denominator', 'lower Vocals by 1/-2 dB', -2],
        ['a repeated decimal boundary', 'lower Vocals by 1.2.3 dB', -0.3],
        ['a repeated sign boundary', 'lower Vocals by --2 dB', -2],
    ])('refuses %s instead of grounding a numeric suffix', (_label, prompt, deltaDb) => {
        const result = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb } }], prompt);

        expect(result.actions).toEqual([]);
    });

    it('grounds an absolute track level and refuses the change and amplitude readings', () => {
        const prompt = 'set Vocals volume to -6 dB';

        const destination = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } }], prompt);
        const asChange = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -6 } }], prompt);
        const asAmplitude = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.5 } }], prompt);

        expect(destination.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -6 } }]);
        expect(asChange.actions).toEqual([]);
        expect(asAmplitude.actions).toEqual([]);
    });

    it('binds an absolute destination instead of its stated source level', () => {
        const prompt = 'set Vocals volume from -12 dB to -6 dB';

        const destination = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } }], prompt);
        const source = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -12 } }], prompt);
        const asAmplitude = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.5 } }], prompt);

        expect(destination.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -6 } }]);
        expect(source.actions).toEqual([]);
        expect(asAmplitude.actions).toEqual([]);
    });

    it('grounds unity when an absolute connector states zero decibels', () => {
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: 0 } }],
            'set Vocals volume to 0 dB'
        );

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: 0 } }]);
    });

    it('reads a level placed with at as the level to land on', () => {
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -12 } }],
            'set Vocals volume at -12 dB'
        );

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -12 } }]);
    });

    it('grounds an absolute master level', () => {
        const result = bridge([{ name: 'setMasterGain', arguments: { gainDb: -3 } }], 'set the master volume to -3 dB');

        expect(result.actions).toEqual([{ type: 'setMasterGain', payload: { gainDb: -3 } }]);
    });

    it('grounds an absolute clip level', () => {
        const result = bridge(
            [{ name: 'setClipGain', arguments: { clipId: vocalTake.id, gainDb: -6 } }],
            'set clip Vocal Take gain to -6 dB'
        );

        expect(result.actions).toEqual([{ type: 'setClipGain', payload: { clipId: vocalTake.id, gainDb: -6 } }]);
    });

    it('grounds an absolute level on a send being created', () => {
        const result = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, levelDb: -10 } }],
            'send Vocals to Reverb at -10 dB'
        );

        expect(result.actions).toEqual([
            {
                type: 'addSend',
                payload: { trackId: vocals.id, busId: reverb.id, levelDb: -10, expectedAbsent: true },
            },
        ]);
    });

    it('grounds a change on a send being created and refuses it as a destination', () => {
        const prompt = 'send Vocals to Reverb down 6 dB';

        const change = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, deltaDb: -6 } }],
            prompt
        );
        const asDestination = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, levelDb: -6 } }],
            prompt
        );

        expect(change.actions).toEqual([
            {
                type: 'addSend',
                payload: { trackId: vocals.id, busId: reverb.id, deltaDb: -6, expectedAbsent: true },
            },
        ]);
        expect(asDestination.actions).toEqual([]);
    });

    it('grounds a change on an existing send', () => {
        const result = bridge(
            [{ name: 'setSend', arguments: { trackId: vocals.id, busId: reverb.id, deltaDb: -2 } }],
            'change send from Vocals to Reverb down 2 dB',
            contextWithSend
        );

        expect(result.actions).toEqual([
            {
                type: 'setSend',
                payload: {
                    trackId: vocals.id,
                    busId: reverb.id,
                    deltaDb: -2,
                    expectedLevel: 0.5,
                    expectedPreFader: false,
                },
            },
        ]);
    });

    it('binds a change stated after a masked reference to the figure, not to the reference connector', () => {
        const prompt = 'send Vocals to Reverb 4 dB lower';

        const change = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, deltaDb: -4 } }],
            prompt
        );
        const asDestination = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, levelDb: -4 } }],
            prompt
        );

        expect(change.actions).toEqual([
            {
                type: 'addSend',
                payload: { trackId: vocals.id, busId: reverb.id, deltaDb: -4, expectedAbsent: true },
            },
        ]);
        expect(asDestination.actions).toEqual([]);
    });

    it('binds a change after punctuation on a masked reference', () => {
        const prompt = 'send Vocals to Reverb: 4 dB lower';

        const change = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, deltaDb: -4 } }],
            prompt
        );
        const wrongDirection = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, deltaDb: 4 } }],
            prompt
        );
        const asDestination = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, levelDb: -4 } }],
            prompt
        );
        const asAmplitude = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, level: 0.63 } }],
            prompt
        );

        expect(change.actions).toEqual([
            {
                type: 'addSend',
                payload: { trackId: vocals.id, busId: reverb.id, deltaDb: -4, expectedAbsent: true },
            },
        ]);
        expect(wrongDirection.actions).toEqual([]);
        expect(asDestination.actions).toEqual([]);
        expect(asAmplitude.actions).toEqual([]);
    });

    it('binds a change on an existing send stated after a masked reference', () => {
        const result = bridge(
            [{ name: 'setSend', arguments: { trackId: vocals.id, busId: reverb.id, deltaDb: -3 } }],
            'change send from Vocals to Reverb 3 dB lower',
            contextWithSend
        );

        expect(result.actions).toEqual([
            {
                type: 'setSend',
                payload: {
                    trackId: vocals.id,
                    busId: reverb.id,
                    deltaDb: -3,
                    expectedLevel: 0.5,
                    expectedPreFader: false,
                },
            },
        ]);
    });

    it('grounds a change smaller than the stored linear gain', () => {
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: 0.5 } }],
            'raise Vocals 0.5 dB'
        );

        expect(vocals.gain).toBe(0.8);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: 0.5 } }]);
    });

    it('grounds an absolute level on a linear gain automation lane', () => {
        const result = bridge(
            [{ name: 'addAutomationPoint', arguments: { laneId: 'lane-vocal-gain', beat: 4, valueDb: -6 } }],
            'add automation point on the Vocals Gain lane at beat 4 at -6 dB'
        );

        expect(result.actions).toEqual([
            { type: 'addAutomationPoint', payload: { laneId: 'lane-vocal-gain', beat: 4, valueDb: -6 } },
        ]);
    });

    it('still grounds a level the request states as an amplitude', () => {
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.8 } }],
            'set Vocals volume to 80%'
        );

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.8 } }]);
    });
});

describe('a decibel level stated on a named track without the word gain or volume', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const fx = createTrack({ id: 'track-fx', name: 'FX' });
    const drumsContext: ProjectContext = {
        ...projectContext,
        tracks: [
            drums,
            {
                ...fx,
                deviceCount: 1,
                devices: [
                    {
                        id: 'device-plate',
                        name: 'Plate',
                        type: 'Native',
                        bypassed: false,
                        parameters: [
                            {
                                id: 'native-threshold',
                                name: 'native-threshold',
                                type: 'float',
                                value: -24,
                                minValue: -60,
                                maxValue: 0,
                                unit: 'dB',
                            },
                        ],
                    },
                ],
            },
            master,
        ],
        selectedTrackId: null,
    };

    function bridgeDrums(calls: Parameters<typeof bridge>[0], prompt: string) {
        return bridge(calls, prompt, drumsContext);
    }

    it('grounds "set ... to" with a decibel figure as an absolute fader level', () => {
        const prompt = 'set Drums to -6 dB';

        const destination = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -6 } }],
            prompt
        );
        const wrongFigure = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -3 } }],
            prompt
        );
        const asChange = bridgeDrums([{ name: 'setTrackGain', arguments: { trackId: drums.id, deltaDb: -6 } }], prompt);
        const asAmplitude = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.5 } }],
            prompt
        );

        expect(destination.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -6 } }]);
        expect(wrongFigure.actions).toEqual([]);
        expect(asChange.actions).toEqual([]);
        expect(asAmplitude.actions).toEqual([]);
    });

    it('grounds a bare "<track> up N dB" as a relative change and refuses the other readings', () => {
        const prompt = 'Drums up 2 dB';

        const change = bridgeDrums([{ name: 'setTrackGain', arguments: { trackId: drums.id, deltaDb: 2 } }], prompt);
        const wrongDirection = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, deltaDb: -2 } }],
            prompt
        );
        const asDestination = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: 2 } }],
            prompt
        );

        expect(change.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, deltaDb: 2 } }]);
        expect(wrongDirection.actions).toEqual([]);
        expect(asDestination.actions).toEqual([]);
    });

    it('grounds a bare "<track> down N dB" as a relative change and refuses the other readings', () => {
        const prompt = 'Drums down 2 dB';

        const change = bridgeDrums([{ name: 'setTrackGain', arguments: { trackId: drums.id, deltaDb: -2 } }], prompt);
        const wrongDirection = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, deltaDb: 2 } }],
            prompt
        );
        const asDestination = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -2 } }],
            prompt
        );

        expect(change.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, deltaDb: -2 } }]);
        expect(wrongDirection.actions).toEqual([]);
        expect(asDestination.actions).toEqual([]);
    });

    it('does not read a figure with no decibel unit or a percentage as a decibel level', () => {
        const noUnit = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -6 } }],
            'set Drums to -6'
        );
        const percent = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.5 } }],
            'set Drums to 50%'
        );
        const percentPan = bridgeDrums(
            [{ name: 'setTrackPan', arguments: { trackId: drums.id, pan: 50 } }],
            'set Drums to 50%'
        );

        expect(noUnit.actions).toEqual([]);
        expect(percent.actions).toEqual([]);
        expect(percentPan.actions).toEqual([]);
    });

    it('does not ground a different action on the same words', () => {
        const prompt = 'set Drums to -6 dB';

        const pan = bridgeDrums([{ name: 'setTrackPan', arguments: { trackId: drums.id, pan: -6 } }], prompt);
        const deviceParameter = bridgeDrums(
            [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'device-plate', paramId: 'native-threshold', value: -6 },
                },
            ],
            prompt
        );

        expect(pan.actions).toEqual([]);
        expect(deviceParameter.actions).toEqual([]);
    });

    it('refuses a fader level for a name that is a device, not a track', () => {
        const prompt = 'set the Plate to -6 dB';

        const onHostTrack = bridgeDrums([{ name: 'setTrackGain', arguments: { trackId: fx.id, gainDb: -6 } }], prompt);
        const onOtherTrack = bridgeDrums(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -6 } }],
            prompt
        );

        expect(onHostTrack.actions).toEqual([]);
        expect(onOtherTrack.actions).toEqual([]);
    });

    it('still grounds a device parameter stated in decibels with its parameter named', () => {
        const result = bridgeDrums(
            [
                {
                    name: 'setDeviceParameter',
                    arguments: { deviceId: 'device-plate', paramId: 'native-threshold', value: -6 },
                },
            ],
            'set native-threshold on device-plate to -6 dB'
        );

        expect(result.actions).toHaveLength(1);
    });
});

describe('a referenced level phrase grounds a fader only on the track it names', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const keys = createTrack({ id: 'track-keys', name: 'Keys', kind: 'midi' });
    const compContext: ProjectContext = {
        ...projectContext,
        tracks: [
            {
                ...drums,
                deviceCount: 1,
                devices: [
                    {
                        id: 'device-comp',
                        name: 'Comp',
                        type: 'Comp',
                        bypassed: false,
                        parameters: [
                            {
                                id: 'comp-threshold',
                                name: 'Threshold',
                                type: 'float',
                                value: -24,
                                minValue: -60,
                                maxValue: 0,
                                unit: 'dB',
                            },
                            {
                                id: 'comp-makeup',
                                name: 'Makeup',
                                type: 'float',
                                value: 0,
                                minValue: 0,
                                maxValue: 24,
                                unit: 'dB',
                            },
                        ],
                    },
                ],
            },
            keys,
            createTrack({ id: 'vca-strings', name: 'Strings', kind: 'vca', gain: 1 }),
            master,
        ],
        selectedTrackId: null,
    };

    function bridgeComp(calls: Parameters<typeof bridge>[0], prompt: string) {
        return bridge(calls, prompt, compContext);
    }

    it.each([
        ['set Threshold to -6 dB on Drums', drums, { gainDb: -6 }],
        ['set the Threshold to -6 dB on Drums', drums, { gainDb: -6 }],
        ['Makeup up 2 dB on Drums', drums, { deltaDb: 2 }],
        ['Threshold down 6 dB on Drums', drums, { deltaDb: -6 }],
        ['set Strings to -6 dB on Keys', keys, { gainDb: -6 }],
        ['Strings up 2 dB on Keys', keys, { deltaDb: 2 }],
    ])('does not read "%s" as a fader level on the track it mentions later', (prompt, track, value) => {
        const result = bridgeComp([{ name: 'setTrackGain', arguments: { trackId: track.id, ...value } }], prompt);

        expect(result.actions).toEqual([]);
    });

    it.each([
        ['set Drums to -6 dB', drums, { gainDb: -6 }],
        ['set the Drums to -6 dB', drums, { gainDb: -6 }],
        ['Drums up 2 dB', drums, { deltaDb: 2 }],
        ['Keys down 2 dB', keys, { deltaDb: -2 }],
    ])('still grounds "%s" on the track the phrase names', (prompt, track, value) => {
        const result = bridgeComp([{ name: 'setTrackGain', arguments: { trackId: track.id, ...value } }], prompt);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: track.id, ...value } }]);
    });

    it('refuses a fader level on the other track when the phrase names a different track', () => {
        const result = bridgeComp(
            [{ name: 'setTrackGain', arguments: { trackId: keys.id, gainDb: -6 } }],
            'set Drums to -6 dB'
        );

        expect(result.actions).toEqual([]);
    });
});

describe('a referenced level phrase counts only with nothing but the figure after it', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const drumsContext: ProjectContext = {
        ...projectContext,
        tracks: [drums, master],
        selectedTrackId: null,
    };

    it.each([
        'set Drums to normalize to -1 dB',
        'set Drums to normalize at -6 dB',
        'set Drums to peak at -6 dB',
        'set Drums to limit at -1 dB',
        'set Drums to clip at -1 dB',
        'set Drums to send -6 dB',
        'set Drums to -6 dB send',
        'set Drums to threshold -6 dB',
        'set Drums to -6 dB threshold',
        'set Drums to cut 3 dB at 200 Hz',
        'set Drums to boost 200 Hz by 3 dB',
    ])('does not read "%s" as a fader level', (prompt) => {
        const figure = /(-?\d+(?:\.\d+)?) dB/u.exec(prompt)?.[1] ?? '0';
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: Number(figure) } }],
            prompt,
            drumsContext
        );

        expect(result.actions).toEqual([]);
    });

    it.each([
        ['set Drums to -6 dB', { gainDb: -6 }],
        ['set the Drums to -6 dB', { gainDb: -6 }],
        ['please set Drums to -6 dB', { gainDb: -6 }],
        ['set Drums to -6 dB please', { gainDb: -6 }],
        ['set Drums to -6 dB.', { gainDb: -6 }],
        ['set Drums to +3 dB', { gainDb: 3 }],
        ['Drums up 2 dB', { deltaDb: 2 }],
        ['the Drums down 2 dB', { deltaDb: -2 }],
        ['please Drums up 2 dB please', { deltaDb: 2 }],
    ])('still grounds "%s"', (prompt, value) => {
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, ...value } }],
            prompt,
            drumsContext
        );

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, ...value } }]);
    });
});

describe('the words a referenced level phrase is matched on', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const keys = createTrack({ id: 'track-keys', name: 'Keys', kind: 'midi' });
    const drumsContext: ProjectContext = {
        ...projectContext,
        tracks: [drums, keys, createTrack({ id: 'vca-strings', name: 'Strings', kind: 'vca', gain: 1 }), master],
        selectedTrackId: drums.id,
    };

    function bridgeDrums(prompt: string, value: Record<string, number>, trackId: string = drums.id) {
        return bridge([{ name: 'setTrackGain', arguments: { trackId, ...value } }], prompt, drumsContext);
    }

    it.each([
        ['Set Drums to -6 dB', { gainDb: -6 }],
        ['SET THE DRUMS TO -6 DB', { gainDb: -6 }],
        ['drums UP 2 dB', { deltaDb: 2 }],
    ])('reads "%s" without regard to case', (prompt, value) => {
        const result = bridgeDrums(prompt, value);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, ...value } }]);
    });

    it('lets "the" stand before the reference and no other article', () => {
        const withThe = bridgeDrums('set the Drums to -6 dB', { gainDb: -6 });
        const withA = bridgeDrums('set a Drums to -6 dB', { gainDb: -6 });
        const withAn = bridgeDrums('set an Drums to -6 dB', { gainDb: -6 });

        expect(withThe.actions).toHaveLength(1);
        expect(withA.actions).toEqual([]);
        expect(withAn.actions).toEqual([]);
    });

    it.each([
        ['set to -6 dB', { gainDb: -6 }],
        ['set the to -6 dB', { gainDb: -6 }],
        ['up 2 dB', { deltaDb: 2 }],
        ['down 2 dB', { deltaDb: -2 }],
        ['Okay, up 2 dB', { deltaDb: 2 }],
        ['Okay, down 2 dB', { deltaDb: -2 }],
    ])('does not read "%s", which names no track, as a level on the selected track', (prompt, value) => {
        const result = bridgeDrums(prompt, value);

        expect(result.actions).toEqual([]);
    });

    it.each(['set-Drums to -6 dB', 'set: Drums to -6 dB', 'set, Drums to -6 dB', 'setDrums to -6 dB'])(
        'does not read "%s", which breaks the words apart another way, as a fader level',
        (prompt) => {
            const result = bridgeDrums(prompt, { gainDb: -6 });

            expect(result.actions).toEqual([]);
        }
    );

    it.each(['reset Drums to -6 dB', 'we set Drums to -6 dB', 'then set Drums to -6 dB', 'do not set Drums to -6 dB'])(
        'does not read "%s", where "set" does not open the clause, as a fader level',
        (prompt) => {
            const result = bridgeDrums(prompt, { gainDb: -6 });

            expect(result.actions).toEqual([]);
        }
    );

    it.each(['Drums up is -6 dB', 'Drums up seems to be -6 dB', 'set Drums to is -6 dB'])(
        'does not read "%s", which describes the level, as a fader level',
        (prompt) => {
            const absolute = bridgeDrums(prompt, { gainDb: -6 });
            const relative = bridgeDrums(prompt, { deltaDb: 6 });

            expect(absolute.actions).toEqual([]);
            expect(relative.actions).toEqual([]);
        }
    );

    it('refuses the phrase continued onto a track when its own reference is not a track', () => {
        const result = bridge(
            [
                { name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -6 } },
                { name: 'setTrackGain', arguments: { trackId: keys.id, gainDb: -3 } },
            ],
            'set Strings to -6 dB, Keys to -3 dB',
            drumsContext
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections.map((rejection) => rejection.reason)).toEqual([
            'Provider action is not grounded in the user request',
            'Provider action is not grounded in the user request',
        ]);
    });

    it('grounds the phrase continued onto a second track when its own reference is a track', () => {
        const prompt = 'set Drums to -6 dB, Keys to -3 dB';

        const result = bridge(
            [
                { name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -6 } },
                { name: 'setTrackGain', arguments: { trackId: keys.id, gainDb: -3 } },
            ],
            prompt,
            drumsContext
        );

        expect(result.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -6 } },
            { type: 'setTrackGain', payload: { trackId: keys.id, gainDb: -3 } },
        ]);
    });
});

describe("a referenced level phrase is a fallback, read only when main's reading refuses and every clause is accounted for", () => {
    const drums = createTrack({
        id: 'track-drums',
        name: 'Drums',
        sends: [{ busId: 'track-reverb', level: 0.5, preFader: false }],
    });
    const keys = createTrack({ id: 'track-keys', name: 'Keys', kind: 'midi' });
    const bass = createTrack({ id: 'track-bass', name: 'Bass' });
    const mixContext: ProjectContext = {
        ...projectContext,
        tracks: [
            {
                ...drums,
                deviceCount: 1,
                devices: [
                    {
                        id: 'device-comp',
                        name: 'Comp',
                        type: 'Comp',
                        bypassed: false,
                        parameters: [
                            {
                                id: 'comp-threshold',
                                name: 'Threshold',
                                type: 'float',
                                value: -24,
                                minValue: -60,
                                maxValue: 0,
                                unit: 'dB',
                            },
                        ],
                    },
                ],
            },
            {
                ...keys,
                deviceCount: 1,
                devices: [{ id: 'device-gate', name: 'Gate', type: 'Gate', bypassed: false, parameters: [] }],
            },
            bass,
            reverb,
            master,
        ],
        selectedTrackId: null,
    };

    function gain(track: ProjectTrack, value: Record<string, number>) {
        return { name: 'setTrackGain', arguments: { trackId: track.id, ...value } };
    }

    const bypassComp = { name: 'bypassDevice', arguments: { deviceId: 'device-comp', bypassed: true } };
    const bypassGate = { name: 'bypassDevice', arguments: { deviceId: 'device-gate', bypassed: true } };

    function faderChangesOnDrums(result: ReturnType<typeof bridge>) {
        return result.actions.filter((action) => action.type === 'setTrackGain' && action.payload.trackId === drums.id);
    }

    it.each([
        ['set Drums to -6 dB, turn the Comp off instead', [gain(drums, { gainDb: -6 }), bypassComp]],
        ['Drums up 2 dB, switch to the Reverb send', [gain(drums, { deltaDb: 2 }), bypassComp]],
        ['set Drums to -6 dB, switch that to Bass', [gain(drums, { gainDb: -6 })]],
        ['set Drums to -6 dB, turn it into a send', [gain(drums, { gainDb: -6 })]],
        ['Drums up 2 dB, turn the Comp off', [gain(drums, { deltaDb: 2 }), bypassGate]],
        ['set Drums to -6 dB, turn the Comp off', [gain(drums, { gainDb: -6 }), bypassComp]],
        ['set Drums to -6 dB, volume on the Reverb send', [gain(drums, { gainDb: -6 })]],
        ['set Drums to -6 dB, gain on the Reverb send', [gain(drums, { gainDb: -6 })]],
        ['Drums up 2 dB, quieter on the Reverb send', [gain(drums, { deltaDb: 2 })]],
        ['set Drums to -6 dB, actually, set Bass to -6 dB', [gain(drums, { gainDb: -6 }), gain(bass, { gainDb: -6 })]],
        ['Drums up 2 dB, actually, Bass up 2 dB', [gain(drums, { deltaDb: 2 }), gain(bass, { deltaDb: 2 })]],
        ['set Drums to -6 dB, hmm, set Bass to -6 dB', [gain(drums, { gainDb: -6 }), gain(bass, { gainDb: -6 })]],
        ['set Drums to -6 dB, well, set Bass to -6 dB', [gain(drums, { gainDb: -6 }), gain(bass, { gainDb: -6 })]],
        ['set Drums to -6 dB, instead, gain Bass to -3 dB', [gain(drums, { gainDb: -6 }), gain(bass, { gainDb: -3 })]],
        ['instead, set Drums to -6 dB', [gain(drums, { gainDb: -6 })]],
        ['set Drums to -6 dB, sure', [gain(drums, { gainDb: -6 })]],
        ['set Drums to -6 dB, yes', [gain(drums, { gainDb: -6 })]],
        ['set Drums to -6 dB, thanks a lot', [gain(drums, { gainDb: -6 })]],
        [
            'set Drums to -6 dB, and mute Keys',
            [gain(drums, { gainDb: -6 }), { name: 'muteTrack', arguments: { trackId: keys.id, muted: true } }],
        ],
        ['set Drums to -6 dB, only in the chorus', [gain(drums, { gainDb: -6 })]],
        ['set Drums to -6 dB, on Keys', [gain(drums, { gainDb: -6 })]],
        ['set Drums to -6 dB, instead', [gain(drums, { gainDb: -6 })]],
        ['Drums up 2 dB, on the Reverb send', [gain(drums, { deltaDb: 2 })]],
        ['Drums up 2 dB, Reverb send', [gain(drums, { deltaDb: 2 })]],
        ['set Drums to -6 dB, Comp threshold', [gain(drums, { gainDb: -6 })]],
        ['Drums down 2 dB, Comp threshold', [gain(drums, { deltaDb: -2 })]],
        ['set Drums to -6 dB, send', [gain(drums, { gainDb: -6 })]],
        ['set Drums to -6 dB, threshold', [gain(drums, { gainDb: -6 })]],
        ['set Drums to -1 dB, normalize', [gain(drums, { gainDb: -1 })]],
        ['set Drums to -1 dB, peak', [gain(drums, { gainDb: -1 })]],
    ])('puts no fader level on Drums for "%s", which main refused', (prompt, calls) => {
        const result = bridge(calls, prompt, mixContext);

        expect(faderChangesOnDrums(result)).toEqual([]);
    });

    it.each([
        ['set Drums to -6 dB, please', { gainDb: -6 }],
        ['set Drums to -6 dB, thanks', { gainDb: -6 }],
        ['Set Drums to -6 dB, Thanks.', { gainDb: -6 }],
        ['set Drums to -6 dB, ok', { gainDb: -6 }],
        ['okay, set Drums to -6 dB', { gainDb: -6 }],
        ['Drums up 2 dB, thank you', { deltaDb: 2 }],
        ['Drums up 2 dB, OKAY!', { deltaDb: 2 }],
    ])('grounds "%s", whose other clause is strict courtesy', (prompt, value) => {
        const result = bridge([gain(drums, value)], prompt, mixContext);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, ...value } }]);
    });

    it('grounds a referenced level phrase beside a coordinated list that grounds its own calls', () => {
        const result = bridge(
            [gain(drums, { deltaDb: 2 }), gain(bass, { deltaDb: -3 }), gain(keys, { deltaDb: -3 })],
            'Drums up 2 dB, and turn the Bass and the Keys down 3 dB',
            mixContext
        );

        expect(result.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: drums.id, deltaDb: 2 } },
            { type: 'setTrackGain', payload: { trackId: bass.id, deltaDb: -3 } },
            { type: 'setTrackGain', payload: { trackId: keys.id, deltaDb: -3 } },
        ]);
    });

    it.each([
        ['set Drums to -6 dB, then turn the Bass and the Keys down 3 dB instead of that', { gainDb: -6 }],
        ['set Drums to -6 dB, then turn the Bass and the Keys down 3 dB instead', { gainDb: -6 }],
        ['Drums up 2 dB, and turn the Bass and the Keys down 3 dB instead', { deltaDb: 2 }],
        ['Drums up 2 dB, and turn the Bass and the Keys down 3 dB just kidding', { deltaDb: 2 }],
        ['set Drums to -6 dB, and turn the Bass and the Keys down 3 dB only in the chorus', { gainDb: -6 }],
        ['set Drums to -6 dB, and turn the Drums and the Bass down 3 dB', { gainDb: -6 }],
    ])('counts the list in "%s" as unread when the batch answers none of its members', (prompt, value) => {
        const result = bridge([gain(drums, value)], prompt, mixContext);

        expect(result.actions).toEqual([]);
    });

    it.each([
        ['none', []],
        ['only Bass', [gain(bass, { deltaDb: -3 })]],
    ])('counts a resolved coordinated list as unread when the batch answers %s of its members', (_name, members) => {
        const result = bridge(
            [gain(drums, { deltaDb: 2 }), ...members],
            'Drums up 2 dB, and turn the Bass and the Keys down 3 dB',
            mixContext
        );

        expect(result.actions).toEqual([]);
    });

    it.each([
        ['Drums and Bass up 2 dB', [gain(drums, { deltaDb: 2 }), gain(bass, { deltaDb: 2 })]],
        [
            'set Drums, Bass and Keys to -6 dB',
            [gain(drums, { gainDb: -6 }), gain(bass, { gainDb: -6 }), gain(keys, { gainDb: -6 })],
        ],
    ])('grounds the whole list in "%s" once the batch answers every member', (prompt, calls) => {
        const result = bridge(calls, prompt, mixContext);

        expect(result.actions).toHaveLength(calls.length);
    });

    it("keeps main's refusal of a referenced level clause beside a clause that is not one", () => {
        const result = bridge(
            [gain(drums, { deltaDb: -2 }), gain(bass, { gainDb: -6 })],
            'turn Drums down 2 dB, set Bass to -6 dB',
            mixContext
        );

        expect(result.rejections).not.toEqual([]);
        expect(
            result.actions.filter((action) => action.type === 'setTrackGain' && action.payload.trackId === bass.id)
        ).toEqual([]);
    });

    it('refuses a referenced level phrase beside a clause that grounds a call of its own', () => {
        const mute = bridge(
            [gain(drums, { gainDb: -6 }), { name: 'muteTrack', arguments: { trackId: keys.id, muted: true } }],
            'set Drums to -6 dB, and mute Keys',
            mixContext
        );
        const pan = bridge(
            [gain(drums, { gainDb: -6 }), { name: 'setTrackPan', arguments: { trackId: bass.id, pan: -30 } }],
            'set Drums to -6 dB and pan Bass 30% left',
            mixContext
        );

        expect(faderChangesOnDrums(mute)).toEqual([]);
        expect(faderChangesOnDrums(pan)).toEqual([]);
    });

    it('does not read a directional clause as a command when the batch plans no directional action', () => {
        const result = bridge([gain(drums, { gainDb: -6 })], 'set Drums to -6 dB, turn the Comp off', mixContext);

        expect(result.actions).toEqual([]);
    });
});

describe('a request main grounds is grounded exactly as main grounds it', () => {
    const drums = createTrack({
        id: 'track-drums',
        name: 'Drums',
        sends: [{ busId: 'track-reverb', level: 0.5, preFader: false }],
    });
    const bass = createTrack({ id: 'track-bass', name: 'Bass' });
    const vocalsWithSend = createTrack({
        id: 'track-vocals',
        name: 'Vocals',
        sends: [{ busId: 'track-reverb', level: 0.5, preFader: false }],
    });
    const mixContext: ProjectContext = {
        ...projectContext,
        tracks: [
            {
                ...drums,
                deviceCount: 1,
                devices: [
                    {
                        id: 'device-comp',
                        name: 'Comp',
                        type: 'Comp',
                        bypassed: false,
                        parameters: [
                            {
                                id: 'comp-threshold',
                                name: 'Threshold',
                                type: 'float',
                                value: -24,
                                minValue: -60,
                                maxValue: 0,
                                unit: 'dB',
                            },
                            {
                                id: 'comp-ratio',
                                name: 'Ratio',
                                type: 'float',
                                value: 4,
                                minValue: 1,
                                maxValue: 20,
                                unit: 'dB',
                            },
                        ],
                    },
                ],
            },
            bass,
            vocalsWithSend,
            reverb,
            master,
        ],
        selectedTrackId: null,
    };

    function gain(track: ProjectTrack, value: Record<string, number>) {
        return { name: 'setTrackGain', arguments: { trackId: track.id, ...value } };
    }

    /** The row is one main grounds, and the head result is exactly the one main's catalog reading gives. */
    function groundsAsMain(calls: Parameters<typeof bridge>[0], prompt: string) {
        catalogReading.catalogReads = 0;
        const head = bridge(calls, prompt, mixContext);
        expect(catalogReading.catalogReads).toBe(1);
        catalogReading.withholdsReferencedLevelPhrases = true;
        try {
            const main = bridge(calls, prompt, mixContext);

            expect(main.rejections).toEqual([]);
            expect(head).toEqual(main);
        } finally {
            catalogReading.withholdsReferencedLevelPhrases = false;
        }
        return head;
    }

    it.each([
        ['turn the Drums down 3 dB and the Bass down 2 dB', [-3, -2]],
        ['turn the Drums up 3 dB and the Bass up 2 dB', [3, 2]],
        ['put the Drums at -3 dB and the Bass at -2 dB', [-3, -2]],
    ])('grounds "%s" on the two tracks it names, in the provider\'s order', (prompt, [drumsFigure, bassFigure]) => {
        const absolute = prompt.includes(' at ');
        const key = absolute ? 'gainDb' : 'deltaDb';

        const result = groundsAsMain(
            [gain(bass, { [key]: bassFigure! }), gain(drums, { [key]: drumsFigure! })],
            prompt
        );

        expect(result.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: bass.id, [key]: bassFigure } },
            { type: 'setTrackGain', payload: { trackId: drums.id, [key]: drumsFigure } },
        ]);
    });

    it("grounds a send adjustment beside a second track's level the way main does", () => {
        const result = groundsAsMain(
            [
                { name: 'setSend', arguments: { trackId: vocalsWithSend.id, busId: reverb.id, deltaDb: -3 } },
                { name: 'setSend', arguments: { trackId: drums.id, busId: reverb.id, deltaDb: -2 } },
            ],
            'adjust send on Vocals to Reverb down 3 dB and the Drums down 2 dB'
        );

        expect(result.actions.map((action) => action.type)).toEqual(['setSend', 'setSend']);
    });

    it.each([
        ['set Threshold to -20 dB and turn Drums down 2 dB'],
        ['turn Drums down 2 dB and set Threshold to -20 dB'],
        ['set the compressor to -6 dB and turn Drums down 2 dB'],
        ['turn Drums down 2 dB, set the Ratio to -6 dB'],
    ])('grounds only the fader change in "%s", leaving the device level to its own clause', (prompt) => {
        const result = groundsAsMain([gain(drums, { deltaDb: -2 })], prompt);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, deltaDb: -2 } }]);
    });
});

describe('the figure and clause shapes a referenced level phrase is read from', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const drumsContext: ProjectContext = {
        ...projectContext,
        tracks: [drums, master],
        selectedTrackId: null,
    };

    function bridgeDrums(prompt: string, value: Record<string, number>) {
        return bridge([{ name: 'setTrackGain', arguments: { trackId: drums.id, ...value } }], prompt, drumsContext);
    }

    it.each([
        ['set Drums to -1.5 dB', { gainDb: -1.5 }],
        ['Drums up 1.5 dB', { deltaDb: 1.5 }],
        ['set Drums to .5 dB', { gainDb: 0.5 }],
        ['Drums down .5 dB', { deltaDb: -0.5 }],
        ['set Drums to -6 d b', { gainDb: -6 }],
        ['Drums up 2 d b', { deltaDb: 2 }],
        ['   set Drums to -6 dB', { gainDb: -6 }],
        ['\n  Drums up 2 dB', { deltaDb: 2 }],
    ])('grounds "%s" at the figure it states', (prompt, value) => {
        const result = bridgeDrums(prompt, value);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, ...value } }]);
    });

    it.each([
        ['set Drums to -1.5 dB', { gainDb: -1.4 }],
        ['set Drums to .5 dB', { gainDb: 5 }],
        ['set Drums to -6 d b', { gainDb: -66 }],
    ])('refuses "%s" for a figure other than the one it states', (prompt, value) => {
        const result = bridgeDrums(prompt, value);

        expect(result.actions).toEqual([]);
    });

    it.each([
        ['could you set Drums to -6 dB', { gainDb: -6 }],
        ['Could you please set Drums to -6 dB', { gainDb: -6 }],
        ['could you please please set Drums to -6 dB', { gainDb: -6 }],
        ['please would you Drums up 2 dB', { deltaDb: 2 }],
    ])('grounds "%s", reading the polite carrier as it reads "please"', (prompt, value) => {
        const result = bridgeDrums(prompt, value);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, ...value } }]);
    });

    it.each(['please please set Drums to -6 dB', 'could you please please please set Drums to -6 dB'])(
        'refuses "%s", whose polite words go past the prefix the command reader strips',
        (prompt) => {
            const result = bridgeDrums(prompt, { gainDb: -6 });

            expect(result.actions).toEqual([]);
        }
    );

    it.each(['Drums at -6 dB', 'Drums to -6 dB', 'Drums by -6 dB', 'Drums -6 dB', 'Drums set to -6 dB'])(
        'does not read "%s", which no registered level phrase words, as a fader level',
        (prompt) => {
            const result = bridgeDrums(prompt, { gainDb: -6 });

            expect(result.actions).toEqual([]);
        }
    );

    it('refuses a fader level on a track whose name only contains the one the phrase names', () => {
        const drumsTwo = createTrack({ id: 'track-drums-2', name: 'Drums 2' });
        const context: ProjectContext = { ...drumsContext, tracks: [drums, drumsTwo, master] };
        const onNamed = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -6 } }],
            'set Drums to -6 dB',
            context
        );
        const onContaining = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: drumsTwo.id, gainDb: -6 } }],
            'set Drums to -6 dB',
            context
        );
        const onNamedByLongerName = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -6 } }],
            'set Drums 2 to -6 dB',
            context
        );

        expect(onNamed.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -6 } }]);
        expect(onContaining.actions).toEqual([]);
        expect(onNamedByLongerName.actions).toEqual([]);
    });

    it.each(['Drums volume is -6 dB', 'Drums gain is -6 dB', 'Drums level is -6 dB'])(
        'does not read "%s", which describes the level, as a fader level',
        (prompt) => {
            const result = bridgeDrums(prompt, { gainDb: -6 });

            expect(result.actions).toEqual([]);
        }
    );
});

describe('a track level clause grounds only when nothing but its figure follows (#5551)', () => {
    const drums = createTrack({
        id: 'track-drums',
        name: 'Drums',
        sends: [{ busId: 'track-reverb', level: 0.5, preFader: false }],
    });
    const drumsContext: ProjectContext = {
        ...projectContext,
        tracks: [drums, reverb, master],
        selectedTrackId: null,
    };

    function bridgeDrums(prompt: string, value: Record<string, number>) {
        return bridge([{ name: 'setTrackGain', arguments: { trackId: drums.id, ...value } }], prompt, drumsContext);
    }

    it.each([
        ['turn Drums up 2 dB on the send', { deltaDb: 2 }],
        ['raise Drums 2 dB at 200 Hz', { deltaDb: 2 }],
        ['put Drums at -6 dB on the high shelf', { gainDb: -6 }],
        ['turn Drums up 2 dB in the Chorus', { deltaDb: 2 }],
        ['turn Drums up 2 dB for 2 bars', { deltaDb: 2 }],
        ['turn Drums up 2 dB was too much', { deltaDb: 2 }],
        ['turn Drums up 2 dB sounds good', { deltaDb: 2 }],
        ['set Drums volume to peak at -6 dB', { gainDb: -6 }],
        ['put Drums threshold at -6 dB', { gainDb: -6 }],
        ['set Drums to -6 dB of gain reduction', { gainDb: -6 }],
        ['turn Drums up 2 dB for the send', { deltaDb: 2 }],
        ['turn Drums up 2 dB when the chorus hits', { deltaDb: 2 }],
        ['turn Drums up 2 dB for two bars', { deltaDb: 2 }],
        ['turn Drums up 2 dB because the send needs it', { deltaDb: 2 }],
        ['turn Drums up 2 dB because it only lasts two bars', { deltaDb: 2 }],
        ['raise Drums by 2 dB while keeping the level below 3 dB', { deltaDb: 2 }],
    ])('puts no fader level on Drums for "%s"', (prompt, value) => {
        const result = bridgeDrums(prompt, value);

        expect(result.actions).toEqual([]);
    });

    it.each([
        ['turn Drums up 2 dB', { deltaDb: 2 }],
        ['set Drums to -6 dB', { gainDb: -6 }],
        ['set Drums volume to -6 dB', { gainDb: -6 }],
        ['change the Drums volume to -6 dB', { gainDb: -6 }],
        ['increase the Drums volume to -6 dB', { gainDb: -6 }],
        ['adjust the volume of the Drums to -6 dB', { gainDb: -6 }],
        ['turn Drums up slightly by 2 dB', { deltaDb: 2 }],
        ['lower the volume on the Drums by 2 dB', { deltaDb: -2 }],
        ['turn Drums up just 2 dB', { deltaDb: 2 }],
        ['turn Drums up about 2 dB', { deltaDb: 2 }],
        ['turn Drums up another 2 dB', { deltaDb: 2 }],
        ['turn Drums up a bit by 2 dB', { deltaDb: 2 }],
        ['turn Drums up 2 dB or so', { deltaDb: 2 }],
        ['turn Drums up 2 dB again', { deltaDb: 2 }],
        ['turn Drums up 2 dB too', { deltaDb: 2 }],
        ['turn Drums up 2 dB as well', { deltaDb: 2 }],
        ['turn Drums up 2 dB thanks', { deltaDb: 2 }],
        ['raise Drums by 2 dB instead', { deltaDb: 2 }],
        ['raise Drums by 1 dB while keeping true peak below -1 dBTP', { deltaDb: 1 }],
        ['turn Drums down 3 dB because Drums is too loud', { deltaDb: -3 }],
        ['turn Drums down 3 dB so it sits behind the vocal', { deltaDb: -3 }],
    ])('still grounds "%s"', (prompt, value) => {
        const result = bridgeDrums(prompt, value);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, ...value } }]);
    });
});

describe('a track level clause reads its qualifiers, closings and tails from the shared tables (#5551)', () => {
    const drums = createTrack({
        id: 'track-drums',
        name: 'Drums',
        sends: [{ busId: 'track-reverb', level: 0.5, preFader: false }],
    });
    const bass = createTrack({ id: 'track-bass', name: 'Bass' });
    const gatedVocals: ProjectTrack = {
        ...vocals,
        devices: [{ id: 'device-gate', name: 'Gate', type: 'Gate', bypassed: false, parameters: [] }],
    };
    const tailContext: ProjectContext = {
        ...projectContext,
        sections: [{ id: 'section-chorus', name: 'Chorus', startBeat: 32, endBeat: 48 }],
        tracks: [drums, bass, gatedVocals, reverb, master],
        selectedTrackId: null,
    };

    function bridgeDrums(prompt: string, value: Record<string, number>) {
        return bridge([{ name: 'setTrackGain', arguments: { trackId: drums.id, ...value } }], prompt, tailContext);
    }

    it.each([
        ['Lower the Drums by exactly 3 dB', { deltaDb: -3 }],
        ['Lower the Drums by approximately 3 dB', { deltaDb: -3 }],
        ['Lower the Drums by a further 3 dB', { deltaDb: -3 }],
        ['Lower the Drums by an additional 3 dB', { deltaDb: -3 }],
        ['Lower the Drums by a full 3 dB', { deltaDb: -3 }],
        ['turn Drums up around 2 dB', { deltaDb: 2 }],
        ['turn Drums up roughly 2 dB', { deltaDb: 2 }],
        ['Lower the Drums by 3 dB in the mix', { deltaDb: -3 }],
        ['Lower the Drums by 3 dB overall', { deltaDb: -3 }],
        ['Lower the Drums by 3 dB for me', { deltaDb: -3 }],
        ['lower the volume for the Drums by 2 dB', { deltaDb: -2 }],
        ['turn Drums down 3 dB since Drums is too loud', { deltaDb: -3 }],
        ['turn Drums down 3 dB because its level is too hot', { deltaDb: -3 }],
        ['turn Drums down 3 dB like Vocal Take', { deltaDb: -3 }],
        ['raise Drums by 1 dB while keeping true peak below -1 dBTP', { deltaDb: 1 }],
        ['bump Drums up 2 dB', { deltaDb: 2 }],
        ['bump Drums down 2 dB', { deltaDb: -2 }],
        ['take the Drums down 3 dB', { deltaDb: -3 }],
        ['take Drums up 2 dB', { deltaDb: 2 }],
        ['pull Drums down 3 dB', { deltaDb: -3 }],
        ['pull Drums up 2 dB', { deltaDb: 2 }],
        ['nudge Drums down 3 dB', { deltaDb: -3 }],
        ['nudge Drums up 2 dB', { deltaDb: 2 }],
        ['turn Drums down gently by 3 dB', { deltaDb: -3 }],
        ["I'd like you to lower Drums by 3 dB", { deltaDb: -3 }],
        ['I’d like you to lower Drums by 3 dB', { deltaDb: -3 }],
        ['I would like you to lower Drums by 3 dB', { deltaDb: -3 }],
        ['will you lower Drums by 3 dB', { deltaDb: -3 }],
        ['hey, lower Drums by 3 dB', { deltaDb: -3 }],
        ['lower Drums by 3 dB thanks a lot', { deltaDb: -3 }],
        ['lower Drums by 3 dB right now', { deltaDb: -3 }],
        ['lower Drums by 3 dB now', { deltaDb: -3 }],
        ['lower Drums by 3 dB please', { deltaDb: -3 }],
        ['turn Drums up 2 dB or so', { deltaDb: 2 }],
        ['Lower Drums in the mix by 3 dB', { deltaDb: -3 }],
        ['lower the volume of Drums by 3 dB', { deltaDb: -3 }],
        ['raise the gain on Drums by 2 dB', { deltaDb: 2 }],
        ['turn the volume for Drums down 3 dB', { deltaDb: -3 }],
        ['lower the track Drums by 3 dB', { deltaDb: -3 }],
        ['set channel Drums to -6 dB', { gainDb: -6 }],
        ['turn my Drums down 3 dB', { deltaDb: -3 }],
    ])('grounds "%s"', (prompt, value) => {
        const result = bridgeDrums(prompt, value);

        expect(result.actions, JSON.stringify(result.rejections)).toEqual([
            { type: 'setTrackGain', payload: { trackId: drums.id, ...value } },
        ]);
    });

    it.each([
        ['turn Drums down 3 dB because it peaks at 3 dB', { deltaDb: -3 }],
        ['turn Drums down 3 dB because it is too loud in the Chorus', { deltaDb: -3 }],
        ['turn Drums down 3 dB because Vocal Take is too quiet', { deltaDb: -3 }],
        ['turn Drums down 3 dB because Gate is too loud', { deltaDb: -3 }],
        ['turn Drums down 3 dB because it only lasts two beats', { deltaDb: -3 }],
        ['turn Drums down 3 dB because the sends need it', { deltaDb: -3 }],
        ['lower Drums on Reverb by 3 dB', { deltaDb: -3 }],
        ['turn Drums down for 3 dB', { deltaDb: -3 }],
        ['turn Drums down the bus 3 dB', { deltaDb: -3 }],
        ['put Drums trim at -6 dB', { gainDb: -6 }],
        ['lower Drums automation by 3 dB', { deltaDb: -3 }],
        ['put Drums ceiling at -1 dB', { gainDb: -1 }],
        ['lower Drums highs by 3 dB', { deltaDb: -3 }],
        ['lower Drums pan by 3 dB', { deltaDb: -3 }],
        ['turn Drums up 2 dB at the end', { deltaDb: 2 }],
        ['turn Drums up 2 dB for one measure', { deltaDb: 2 }],
        ['turn Drums up 2 dB in the headphones', { deltaDb: 2 }],
        ['turn Drums up 2 dB to aux', { deltaDb: 2 }],
        ['turn Drums up 2 dB to bus', { deltaDb: 2 }],
        ['Lower Drums by 3 dB at the start', { deltaDb: -3 }],
        ['Lower Drums by 3 dB in the highs', { deltaDb: -3 }],
        ['lower Drums in the chorus by 3 dB', { deltaDb: -3 }],
        ['lower Drums in the intro by 3 dB', { deltaDb: -3 }],
        ['pull Drums down 3 dB on the send', { deltaDb: -3 }],
        ['take the Drums threshold down 3 dB', { deltaDb: -3 }],
        ["I'd like you to lower Drums by 3 dB was too much", { deltaDb: -3 }],
        ['turn Drums down 3 dB like the snare', { deltaDb: -3 }],
        ['raise Drums by 1 dB while keeping true peak below -1 dBTP on the send', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping the low band tame', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping gain reduction low', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping true peak below -1 dBTP by 3 dB', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping the send below -1 dBTP', { deltaDb: 1 }],
        ['turn the clip gain on Drums down 3 dB', { deltaDb: -3 }],
    ])('puts no fader level on Drums for "%s"', (prompt, value) => {
        const result = bridgeDrums(prompt, value);

        expect(result.actions).toEqual([]);
    });

    it.each(['fader', 'volume', 'level'])('grounds a gain automation lane the request names by its %s', (noun) => {
        const call = { name: 'addAutomationLane', arguments: { trackId: drums.id, parameterId: 'gain' } };

        const result = bridge([call], `add automation lane for Drums ${noun}`, tailContext);

        expect(result.actions).toEqual([
            { type: 'addAutomationLane', payload: { ...call.arguments, parameterName: 'Gain' } },
        ]);
    });
});

describe('a track kind noun before a name reads as part of the reference only when it fits the named object (#5551)', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const bass = createTrack({ id: 'track-bass', name: 'Bass' });
    const keys = createTrack({ id: 'track-keys', name: 'Keys', kind: 'midi' });
    const kindContext: ProjectContext = {
        ...projectContext,
        tracks: [drums, bass, keys, reverb, master],
        selectedTrackId: null,
    };
    const drumsVcaContext: ProjectContext = {
        ...kindContext,
        tracks: [...kindContext.tracks, createTrack({ id: 'vca-drums', name: 'Drums', kind: 'vca', gain: 1 })],
    };
    const stringsVcaContext: ProjectContext = {
        ...kindContext,
        tracks: [...kindContext.tracks, createTrack({ id: 'vca-strings', name: 'Strings', kind: 'vca', gain: 1 })],
    };

    function bridgeGain(prompt: string, trackId: string, value: FaderLevel, context: ProjectContext) {
        return bridge([{ name: 'setTrackGain', arguments: { trackId, ...value } }], prompt, context);
    }

    it.each<[string, FaderLevel, ProjectContext]>([
        ['set vca Drums to -6 dB', { gainDb: -6 }, drumsVcaContext],
        ['set the group Drums to -6 dB', { gainDb: -6 }, drumsVcaContext],
        ['set the bus Drums to -6 dB', { gainDb: -6 }, kindContext],
        ['set the return Drums to -6 dB', { gainDb: -6 }, kindContext],
        ['set vca Drums to -6 dB', { gainDb: -6 }, kindContext],
        ['lower the bus Drums by 3 dB', { deltaDb: -3 }, kindContext],
        ['turn the bus Drums down 3 dB', { deltaDb: -3 }, kindContext],
    ])('puts no fader level on the audio track Drums for "%s"', (prompt, value, context) => {
        const result = bridgeGain(prompt, drums.id, value, context);

        expect(result.actions).toEqual([]);
    });

    it.each<[string, ProjectTrack, FaderLevel, ProjectContext]>([
        ['set channel Drums to -6 dB', drums, { gainDb: -6 }, kindContext],
        ['set the track Drums to -6 dB', drums, { gainDb: -6 }, kindContext],
        ['set channel Keys to -6 dB', keys, { gainDb: -6 }, kindContext],
        ['lower the track Keys by 3 dB', keys, { deltaDb: -3 }, kindContext],
        ['lower the volume of the Keys track by 3 dB', keys, { deltaDb: -3 }, kindContext],
        ['turn the volume for the track Drums down 3 dB', drums, { deltaDb: -3 }, kindContext],
        ['set the bus Reverb to -6 dB', reverb, { gainDb: -6 }, kindContext],
        ['set the return Reverb to -6 dB', reverb, { gainDb: -6 }, kindContext],
        ['lower the bus Reverb by 3 dB', reverb, { deltaDb: -3 }, kindContext],
        ['turn the bus Reverb down 3 dB', reverb, { deltaDb: -3 }, kindContext],
        [
            'lower the group Drums by 3 dB',
            drumsVcaContext.tracks.find((track) => track.id === 'vca-drums')!,
            { deltaDb: -3 },
            drumsVcaContext,
        ],
        [
            'lower the vca Drums by 3 dB',
            drumsVcaContext.tracks.find((track) => track.id === 'vca-drums')!,
            { deltaDb: -3 },
            drumsVcaContext,
        ],
    ])('still grounds "%s"', (prompt, track, value, context) => {
        const result = bridgeGain(prompt, track.id, value, context);

        expect(result.actions, JSON.stringify(result.rejections)).toEqual([
            { type: 'setTrackGain', payload: { trackId: track.id, ...value } },
        ]);
    });

    it('grounds a VCA level its kind noun names and refuses one a track kind noun names', () => {
        const call = { name: 'setTrackGain', arguments: { trackId: 'vca-strings', gainDb: -6 } };

        expect(bridge([call], 'set the vca Strings gain to -6 dB', stringsVcaContext).actions).toEqual([
            { type: 'setTrackGain', payload: call.arguments },
        ]);
        expect(bridge([call], 'set the bus Strings gain to -6 dB', stringsVcaContext).actions).toEqual([]);
    });
});

describe('a track level clause reads purposes, comparisons and parameter-named words from the shared tables (#5551)', () => {
    const drums = createTrack({
        id: 'track-drums',
        name: 'Drums',
        sends: [{ busId: 'track-reverb', level: 0.5, preFader: false }],
    });
    const riffTake: NonNullable<ProjectTrack['clips']>[number] = {
        ...vocalTake,
        id: 'clip-riff-take',
        name: 'Riff Take',
    };
    const bass = createTrack({ id: 'track-bass', name: 'Bass', clips: [riffTake] });
    const purposeContext: ProjectContext = {
        ...projectContext,
        tracks: [drums, bass, vocals, reverb, master],
        selectedTrackId: null,
    };
    const deviceDrums: ProjectTrack = {
        ...drums,
        deviceCount: 3,
        devices: [
            {
                id: 'device-convolution',
                name: 'Convolution Reverb',
                type: 'builtin-convolution-reverb',
                bypassed: false,
                parameters: [
                    { id: 'conv-mix', name: 'Mix', type: 'float', value: 0.4, minValue: 0, maxValue: 1, unit: '' },
                ],
            },
            {
                id: 'device-gain',
                name: 'Gain',
                type: 'builtin-gain',
                bypassed: false,
                parameters: [
                    {
                        id: 'gain-level',
                        name: 'Gain',
                        type: 'float',
                        value: 0,
                        minValue: -60,
                        maxValue: 24,
                        unit: 'dB',
                    },
                ],
            },
            {
                id: 'device-sampler',
                name: 'Sampler',
                type: 'plugin',
                bypassed: false,
                parameters: [
                    {
                        id: 'volume',
                        name: 'Volume',
                        type: 'float',
                        value: 0,
                        minValue: -60,
                        maxValue: 6,
                        unit: 'dB',
                    },
                    { id: 'level', name: 'Level', type: 'float', value: 0, minValue: -60, maxValue: 6, unit: 'dB' },
                ],
            },
        ],
    };
    const deviceContext: ProjectContext = { ...purposeContext, tracks: [deviceDrums, bass, vocals, reverb, master] };
    const mixBusContext: ProjectContext = {
        ...purposeContext,
        tracks: [drums, createTrack({ id: 'track-mix', name: 'Mix', kind: 'bus' }), reverb, master],
    };

    function gain(trackId: string, value: Record<string, number>) {
        return { name: 'setTrackGain', arguments: { trackId, ...value } };
    }

    it.each([
        ['turn Drums up 2 dB or so', { deltaDb: 2 }],
        ['turn Drums up 2 dB so it sits better', { deltaDb: 2 }],
        ['turn Drums up 2 dB so that it sits better', { deltaDb: 2 }],
        ['turn Drums up 2 dB so the vocal sits', { deltaDb: 2 }],
        ['turn Drums up 2 dB so the vocal sits better', { deltaDb: 2 }],
        ['turn Drums up 2 dB so that the kick cuts through', { deltaDb: 2 }],
        ['turn Drums up 2 dB so Drums sits better', { deltaDb: 2 }],
        ['Lower Drums in the mix by 3 dB', { deltaDb: -3 }],
        ['Turn Drums up in the mix by 2 dB', { deltaDb: 2 }],
        ['Lower Drums overall by 3 dB', { deltaDb: -3 }],
        ['Lower Drums by 3 dB in the mix please', { deltaDb: -3 }],
        ['Lower Drums by 3 dB overall thanks', { deltaDb: -3 }],
        ['Lower Drums by 3 dB for me please', { deltaDb: -3 }],
        ['Lower Drums by 3 dB please, in the mix', { deltaDb: -3 }],
        ['turn Drums up 2 dB to make room for the vocal', { deltaDb: 2 }],
        ['lower Drums by 3 dB relative to the current level', { deltaDb: -3 }],
        ['make Drums 3 dB quieter than before', { deltaDb: -3 }],
        ['make Drums 3 dB louder than it is', { deltaDb: 3 }],
        ['turn Drums up an extra 2 dB', { deltaDb: 2 }],
        ['turn Drums up a little by 2 dB', { deltaDb: 2 }],
        ['turn Drums up a touch by 2 dB', { deltaDb: 2 }],
        ['turn Drums up 2 dB now', { deltaDb: 2 }],
        ['raise Drums by 1 dB while keeping the true peak below -1 dBTP', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping true peak under -1 dBTP', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping true peak above -1 dBTP', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping true peak over -1 dBTP', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping true peak at -1 dBTP', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping true peak at most -1 dBTP', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping true peak at least -1 dBTP', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping true peak no more than -1 dBTP', { deltaDb: 1 }],
        ['raise Drums by 1 dB while keeping true peak no less than -1 dBTP', { deltaDb: 1 }],
    ])('grounds "%s"', (prompt, value) => {
        const result = bridge([gain(drums.id, value)], prompt, purposeContext);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, ...value } }]);
    });

    it.each([
        ['turn Drums up 2 dB or so on Reverb', { deltaDb: 2 }],
        ['turn Drums up 2 dB or so on the low band', { deltaDb: 2 }],
        ['turn Drums up 2 dB to Reverb', { deltaDb: 2 }],
        ['turn Drums up 2 dB to Reverb bus', { deltaDb: 2 }],
        ['turn Drums up 2 dB to the low band', { deltaDb: 2 }],
        ['turn Drums up 2 dB to the send', { deltaDb: 2 }],
        ['turn Drums up 2 dB to its bus', { deltaDb: 2 }],
        ['turn Drums up 2 dB so Reverb', { deltaDb: 2 }],
        ['turn Drums up 2 dB so the low band', { deltaDb: 2 }],
        ['turn Drums down 3 dB so the send', { deltaDb: -3 }],
        ['turn Drums down 3 dB so the master', { deltaDb: -3 }],
        ['turn Drums up 2 dB so the buses sit', { deltaDb: 2 }],
        ['turn Drums up 2 dB so the bus sits', { deltaDb: 2 }],
        ['Lower Drums in the chorus by 3 dB', { deltaDb: -3 }],
        ['Lower Drums on the send by 3 dB', { deltaDb: -3 }],
        ['make Drums 3 dB louder than the snare', { deltaDb: 3 }],
        ['lower Drums by 3 dB relative to the low band', { deltaDb: -3 }],
        ['set Drums from 3 to -6 dB', { gainDb: -6 }],
        ['raise Drums by 1 dB while keeping true peak near -1 dBTP', { deltaDb: 1 }],
    ])('puts no fader level on Drums for "%s"', (prompt, value) => {
        const result = bridge([gain(drums.id, value)], prompt, purposeContext);

        expect(result.actions).toEqual([]);
    });

    it.each([
        ['turn Riff Take down 3 dB', bass.id, { deltaDb: -3 }],
        ['raise the vocal volume on the snare by 2 dB', vocals.id, { deltaDb: 2 }],
    ])('puts no fader level on the track for "%s"', (prompt, trackId, value) => {
        const result = bridge([gain(trackId, value)], prompt, purposeContext);

        expect(result.actions).toEqual([]);
    });

    it.each([
        'Lower the Drums by 3 dB in the mix',
        'lower the volume of the Drums by 3 dB',
        'lower the gain of the Drums by 3 dB',
        'lower the level of the Drums by 3 dB',
    ])('grounds "%s" beside devices whose parameters are called Mix, Gain, Volume and Level', (prompt) => {
        const result = bridge([gain(drums.id, { deltaDb: -3 })], prompt, deviceContext);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, deltaDb: -3 } }]);
    });

    it.each(['lower the Drums mix by 3 dB', 'lower the reverb mix by 3 dB'])(
        'puts no fader level on Drums for "%s", which names a Mix parameter',
        (prompt) => {
            const result = bridge([gain(drums.id, { deltaDb: -3 })], prompt, deviceContext);

            expect(result.actions).toEqual([]);
        }
    );

    it('grounds "lower the Drums mix by 3 dB" where no device carries a Mix parameter', () => {
        const result = bridge([gain(drums.id, { deltaDb: -3 })], 'lower the Drums mix by 3 dB', purposeContext);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, deltaDb: -3 } }]);
    });

    it('puts no fader level on Drums for "lower Drums by 3 dB in the Mix", which names a bus called Mix', () => {
        const result = bridge([gain(drums.id, { deltaDb: -3 })], 'lower Drums by 3 dB in the Mix', mixBusContext);

        expect(result.actions).toEqual([]);
    });
});

describe('a referenced level continuation or courtesy names only a track (#5600)', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const okay = createTrack({ id: 'track-okay', name: 'Okay' });
    const clipContext: ProjectContext = {
        ...projectContext,
        tracks: [drums, vocals, reverb, master],
        selectedTrackId: null,
    };
    const okayContext: ProjectContext = {
        ...projectContext,
        tracks: [okay, drums, master],
        selectedTrackId: null,
    };

    function gain(trackId: string, value: Record<string, number>) {
        return { name: 'setTrackGain', arguments: { trackId, ...value } };
    }

    it.each([
        ['set Drums to -6 dB, Vocal Take to -3 dB', [gain(drums.id, { gainDb: -6 }), gain(vocals.id, { gainDb: -3 })]],
        ['Drums up 2 dB, Vocal Take up 3 dB', [gain(drums.id, { deltaDb: 2 }), gain(vocals.id, { deltaDb: 3 })]],
        [
            'put the Drums at -6 dB, Vocal Take at -3 dB',
            [gain(drums.id, { gainDb: -6 }), gain(vocals.id, { gainDb: -3 })],
        ],
    ])('puts no fader level on Vocals for "%s", whose continuation names a clip', (prompt, calls) => {
        const result = bridge(calls, prompt, clipContext);

        expect(
            result.actions.filter((action) => action.type === 'setTrackGain' && action.payload.trackId === vocals.id)
        ).toEqual([]);
    });

    it.each([
        ['the list of Okay and Drums', [gain(okay.id, { deltaDb: 2 }), gain(drums.id, { deltaDb: 2 })]],
        ['Drums alone after courtesy', [gain(drums.id, { deltaDb: 2 })]],
    ])('refuses "Okay, Drums up 2 dB" beside a track called Okay read as %s', (_reading, calls) => {
        const result = bridge(calls, 'Okay, Drums up 2 dB', okayContext);

        expect(result.actions).toEqual([]);
    });

    it('still grounds "Okay, Drums up 2 dB" as courtesy when no track is called Okay', () => {
        const result = bridge([gain(drums.id, { deltaDb: 2 })], 'Okay, Drums up 2 dB', clipContext);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, deltaDb: 2 } }]);
    });

    it.each([
        ['raise the vocal by 2 dB', vocals.id, { deltaDb: 2 }],
        ['turn Drums down 2 dB because they are buried', drums.id, { deltaDb: -2 }],
        ['turn Drums down 2 dB, they are too loud', drums.id, { deltaDb: -2 }],
    ])('still grounds "%s"', (prompt, trackId, value) => {
        const result = bridge([gain(trackId, value)], prompt, clipContext);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId, ...value } }]);
    });

    it.each([
        ['set  Drums to -6 dB', { gainDb: -6 }],
        ['set Drums  to -6 dB', { gainDb: -6 }],
        ['Drums  up 2 dB', { deltaDb: 2 }],
    ])('tolerates repeated whitespace between phrase words in "%s"', (prompt, value) => {
        const result = bridge([gain(drums.id, value)], prompt, clipContext);

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: drums.id, ...value } }]);
    });
});

describe('a referenced level continuation reads its reference through the shared mask pattern (#5600)', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const riff: NonNullable<ProjectTrack['clips']>[number] = { ...vocalTake, id: 'clip-riff', name: 'Riff' };
    const bass = createTrack({ id: 'track-bass', name: 'Bass', clips: [riff] });
    const continuationContext: ProjectContext = {
        ...projectContext,
        tracks: [drums, bass, reverb, master],
        selectedTrackId: null,
    };

    function gain(trackId: string, value: FaderLevel) {
        return { name: 'setTrackGain', arguments: { trackId, ...value } };
    }

    it.each<[string, FaderLevel, FaderLevel]>([
        ['set Drums to -6 dB, Riff to -3 dB', { gainDb: -6 }, { gainDb: -3 }],
        ['Drums up 2 dB, Riff up 3 dB', { deltaDb: 2 }, { deltaDb: 3 }],
        ['set Drums to -6 dB, the clip to -3 dB', { gainDb: -6 }, { gainDb: -3 }],
    ])('puts no fader level on Bass for "%s", whose continuation names a clip', (prompt, first, value) => {
        const result = bridge([gain(drums.id, first), gain(bass.id, value)], prompt, continuationContext);

        expect(result.actions.filter((action) => action.type === 'setTrackGain')).toEqual([]);
    });

    it('still grounds a continuation onto a track', () => {
        const calls = [gain(drums.id, { gainDb: -6 }), gain(bass.id, { gainDb: -3 })];

        const result = bridge(calls, 'set Drums to -6 dB, Bass to -3 dB', continuationContext);

        expect(result.actions).toEqual(calls.map((call) => ({ type: call.name, payload: call.arguments })));
    });

    it('puts no fader level on the master for a continuation naming it', () => {
        const calls = [gain(drums.id, { gainDb: -6 }), gain(master.id, { gainDb: -3 })];

        const result = bridge(calls, 'set Drums to -6 dB, the Master to -3 dB', continuationContext);

        expect(
            result.actions.filter((action) => action.type === 'setTrackGain' && action.payload.trackId === master.id)
        ).toEqual([]);
    });
});

describe('a level clause holds each rule the round reads it by (#5551)', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const riff: NonNullable<ProjectTrack['clips']>[number] = { ...vocalTake, id: 'clip-riff', name: 'Riff' };
    const bass = createTrack({ id: 'track-bass', name: 'Bass', clips: [riff] });
    const ruleContext: ProjectContext = {
        ...projectContext,
        sections: [{ id: 'section-chorus', name: 'Chorus', startBeat: 32, endBeat: 48 }],
        tracks: [drums, bass, vocals, reverb, master],
        selectedTrackId: null,
    };

    function gain(trackId: string, value: Record<string, number>) {
        return { name: 'setTrackGain', arguments: { trackId, ...value } };
    }

    function clipGain(clipId: string, gainDb: number) {
        return { name: 'setClipGain', arguments: { clipId, gainDb } };
    }

    it.each(['turn Drums up 2 dB to Vocals', 'turn Drums up 2 dB so Vocals'])(
        'puts no fader level on Drums for "%s", whose reference after the opener is where the level goes',
        (prompt) => {
            const result = bridge([gain(drums.id, { deltaDb: 2 })], prompt, ruleContext);

            expect(result.actions).toEqual([]);
        }
    );

    it('grounds both members of a list the amount word together follows', () => {
        const calls = [gain(drums.id, { deltaDb: -3 }), gain(bass.id, { deltaDb: -3 })];

        const result = bridge(calls, 'lower Drums and Bass together by 3 dB', ruleContext);

        expect(result.actions).toEqual(calls.map((call) => ({ type: call.name, payload: call.arguments })));
    });

    it('grounds a clip level continued onto a four-character clip', () => {
        const calls = [clipGain(vocalTake.id, -6), clipGain(riff.id, -3)];

        const result = bridge(calls, 'set clip Vocal Take gain to -6 dB, Riff to -3 dB', ruleContext);

        expect(result.actions).toEqual(calls.map((call) => ({ type: call.name, payload: call.arguments })));
    });

    it('puts no fader level on the track a continuation reaches through the word clip', () => {
        const context: ProjectContext = { ...ruleContext, selectedTrackId: bass.id, selectedClipId: riff.id };

        const result = bridge(
            [gain(drums.id, { gainDb: -6 }), gain(bass.id, { gainDb: -3 })],
            'set Drums to -6 dB, the clip to -3 dB',
            context
        );

        expect(result.actions.filter((action) => action.type === 'setTrackGain')).toEqual([]);
    });

    it('moves no master level a continuation onto a track states', () => {
        const result = bridge(
            [
                { name: 'setMasterGain', arguments: { gainDb: -3 } },
                { name: 'setMasterGain', arguments: { gainDb: -6 } },
            ],
            'set the Master to -3 dB, Drums to -6 dB',
            ruleContext
        );

        expect(result.actions).not.toContainEqual({ type: 'setMasterGain', payload: { gainDb: -6 } });
    });

    it('puts no track fader level on the master a continuation names', () => {
        const result = bridge(
            [gain(drums.id, { gainDb: -6 }), gain(master.id, { gainDb: -3 })],
            'set Drums to -6 dB, the Master to -3 dB',
            ruleContext
        );

        expect(result.actions.filter((action) => action.type === 'setTrackGain')).toEqual([]);
    });

    it('puts no fader level on a list whose figure a range phrase follows, which a fader declares none of', () => {
        const result = bridge(
            [gain(drums.id, { deltaDb: -3 }), gain(bass.id, { deltaDb: -3 })],
            'lower Drums and Bass by 3 dB in the Chorus',
            ruleContext
        );

        expect(result.actions).toEqual([]);
    });
});

describe('a level noun qualified by an effect or routing word is no fader change (#7558)', () => {
    const drums = createTrack({ id: 'track-drums', name: 'Drums' });
    const bass = createTrack({ id: 'track-bass', name: 'Bass' });
    const keys = createTrack({ id: 'track-keys', name: 'Keys' });
    const fx = createTrack({ id: 'track-fx', name: 'FX' });
    const mixContext: ProjectContext = {
        ...projectContext,
        tracks: [drums, bass, keys, vocals, reverb, master],
        selectedTrackId: null,
    };
    const fxContext: ProjectContext = { ...mixContext, tracks: [drums, bass, keys, vocals, fx, reverb, master] };

    function bridgeDrums(prompt: string, value: FaderLevel) {
        return bridge([{ name: 'setTrackGain', arguments: { trackId: drums.id, ...value } }], prompt, mixContext);
    }

    it.each([
        'lower the fx volume on Drums by 3 dB',
        'lower the delay volume on Drums by 3 dB',
        'lower the reverb volume on Drums by 3 dB',
        'lower the reverb send volume on Drums by 3 dB',
        'lower the aux volume on Drums by 3 dB',
        'lower the return volume on Drums by 3 dB',
        'lower the sidechain volume on Drums by 3 dB',
        'lower the effect level of Drums by 3 dB',
    ])('puts no fader level on Drums for "%s"', (prompt) => {
        expect(bridgeDrums(prompt, { deltaDb: -3 }).actions).toEqual([]);
    });

    it.each([
        ['lower the volume on Drums by 3 dB', { deltaDb: -3 }],
        ['lower the Drums volume by 3 dB', { deltaDb: -3 }],
        ['lower the volume of the Drums by 3 dB', { deltaDb: -3 }],
    ])('still grounds "%s" on the Drums fader', (prompt, value) => {
        expect(bridgeDrums(prompt, value).actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: drums.id, ...value } },
        ]);
    });

    it('grounds the FX track fader for "lower the FX volume by 3 dB" when a track is named FX', () => {
        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: fx.id, deltaDb: -3 } }],
            'lower the FX volume by 3 dB',
            fxContext
        );

        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: fx.id, deltaDb: -3 } }]);
    });

    it('puts no fader level on Drums for "lower the reverb volume on Drums by 3 dB" when no object is named Reverb', () => {
        const noReverbContext: ProjectContext = { ...mixContext, tracks: [drums, bass, keys, vocals, master] };

        const result = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, deltaDb: -3 } }],
            'lower the reverb volume on Drums by 3 dB',
            noReverbContext
        );

        expect(result.actions).toEqual([]);
    });

    describe('an effect word that is the whole target names the bus it is the name of', () => {
        const delays = createTrack({ id: 'track-delays', name: 'Delays', kind: 'bus' });
        const effects = createTrack({ id: 'track-effects', name: 'Effects', kind: 'bus' });
        const busContext: ProjectContext = { ...mixContext, tracks: [drums, bass, vocals, delays, effects, master] };

        it.each([
            ['lower the delay volume by 3 dB', delays.id],
            ['lower the effect volume by 3 dB', effects.id],
        ])('grounds "%s" on that bus fader', (prompt, trackId) => {
            const result = bridge([{ name: 'setTrackGain', arguments: { trackId, deltaDb: -3 } }], prompt, busContext);

            expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId, deltaDb: -3 } }]);
        });

        it('puts no fader level on Vocals for "lower the vocal delay volume by 3 dB"', () => {
            const result = bridge(
                [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -3 } }],
                'lower the vocal delay volume by 3 dB',
                busContext
            );

            expect(result.actions).toEqual([]);
        });

        it('puts no fader level on Drums for "lower the delay volume by 3 dB"', () => {
            expect(bridgeDrums('lower the delay volume by 3 dB', { deltaDb: -3 }).actions).toEqual([]);
        });
    });
});
