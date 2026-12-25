import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { clipProtectionReading } from '../clipProtectionReading';
import { getDeviceParameterPromptScope } from '../getDeviceParameterPromptScope';
import { findTrackControlRestrictionStarts } from '../groundingStrategies/findTrackControlRestrictionStarts';
import { hasTrackControlRestriction } from '../groundingStrategies/hasTrackControlRestriction';
import { refinementProtectionForms } from '../refinementProtectionForms';
import { refinementRequestReading } from '../refinementRequestReading';
import { trackControlProtectionSpans } from '../trackControlProtectionSpans';

const { isTrackControlProtectionQualifier, isTrackControlProtectionVerb, stripTrackControlProtectionSpans } =
    trackControlProtectionSpans;

function createTrack(id: string, name: string, overrides: Partial<ProjectContextTrack> = {}): ProjectContextTrack {
    return {
        id,
        name,
        kind: 'audio',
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
        ...overrides,
    };
}

const leadClip = {
    id: 'clip-lead',
    name: 'Lead',
    type: 'audio' as const,
    startBeat: 0,
    endBeat: 8,
    gain: 1,
    locked: false,
    noteCount: 0,
};

const riffClip = {
    id: 'clip-riff',
    name: 'Riff',
    type: 'audio' as const,
    startBeat: 8,
    endBeat: 16,
    gain: 1,
    locked: false,
    noteCount: 0,
};

const vocalsTrack = createTrack('track-vocals', 'Vocals', {
    deviceCount: 2,
    devices: [
        {
            id: 'dev-reverb',
            type: 'builtin-reverb',
            name: 'Reverb',
            bypassed: false,
            parameters: [
                {
                    id: 'reverb-decay',
                    name: 'Decay',
                    type: 'float',
                    value: 1.5,
                    minValue: 0.1,
                    maxValue: 10,
                    unit: 's',
                },
                { id: 'reverb-mix', name: 'Mix', type: 'float', value: 25, minValue: 0, maxValue: 100, unit: '%' },
            ],
        },
        {
            id: 'dev-gate',
            type: 'builtin-gate',
            name: 'Gate',
            bypassed: false,
            parameters: [
                { id: 'gate-hold', name: 'Hold', type: 'float', value: 10, minValue: 0, maxValue: 500, unit: 'ms' },
                {
                    id: 'gate-threshold',
                    name: 'Threshold',
                    type: 'float',
                    value: -30,
                    minValue: -60,
                    maxValue: 0,
                    unit: 'dB',
                },
            ],
        },
    ],
});
const guitarTrack = createTrack('track-guitar', 'Guitar', {
    clipCount: 2,
    clips: [leadClip, riffClip],
});
const drumsTrack = createTrack('track-drums', 'Drums');
const bassTrack = createTrack('track-bass', 'Bass');
const keysTrack = createTrack('track-keys', 'Keys');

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
    tracks: [vocalsTrack, guitarTrack, drumsTrack, bassTrack, keysTrack],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

const ALL_VERBS = [
    'leave',
    'leaving',
    'keep',
    'keeping',
    'preserve',
    'preserving',
    'retain',
    'retaining',
    'hold',
    'holding',
    'maintain',
    'maintaining',
    'protect',
    'protecting',
] as const;

const EXTENDED_CLOSED_VERBS = ['hold', 'holding', 'maintain', 'maintaining'] as const;

const ALL_CLOSERS = [
    'unchanged',
    'untouched',
    'the same',
    'as is',
    'as it is',
    'as they are',
    'as it was',
    'as they were',
    'as proposed',
    'the way it is',
    'intact',
    'locked',
    'frozen',
    'fixed',
    'safe',
] as const;

describe('getDeviceParameterPromptScope shared protection verbs', () => {
    it.each(ALL_VERBS)('reads %s identically to keep for device parameter protection', (verb) => {
        const prompt = `set the Vocals Reverb decay to 2 s and ${verb} the Reverb mix unchanged`;
        const expected = getDeviceParameterPromptScope(
            'set the Vocals Reverb decay to 2 s and keep the Reverb mix unchanged',
            context
        );

        expect(getDeviceParameterPromptScope(prompt, context)).toEqual(expected);
        expect(expected).toMatchObject({
            assignments: [{ parameter: { id: 'reverb-decay' }, value: 2 }],
            device: { id: 'dev-reverb' },
            protectedParameters: [{ id: 'reverb-mix' }],
            track: { id: 'track-vocals' },
        });
    });

    it.each(['leave', 'keep', 'preserve', 'retain', 'hold', 'maintain', 'protect'])(
        'skips the hold parameter noun before splitting on %s',
        (verb) => {
            const prompt = `set the Vocals Gate hold to 20 ms and ${verb} the threshold unchanged`;

            expect(getDeviceParameterPromptScope(prompt, context)).toMatchObject({
                assignments: [{ parameter: { id: 'gate-hold' }, value: 20 }],
                device: { id: 'dev-gate' },
                protectedParameters: [{ id: 'gate-threshold' }],
                track: { id: 'track-vocals' },
            });
        }
    );

    it.each([
        'set the hold to 20 ms',
        'set the Vocals Gate hold to 20 ms',
        'set the Vocals Gate hold to 20 ms and keep the hold unchanged',
        'set the Vocals Gate hold to 9999 ms and leave the threshold unchanged',
        'set the Vocals Gate hold to 20 ms and maintain the threshold',
    ])('returns null for %s', (prompt) => {
        expect(getDeviceParameterPromptScope(prompt, context)).toBeNull();
    });
});

describe('hasTrackControlRestriction and findTrackControlRestrictionStarts', () => {
    it.each([
        ['protect the Vocals, lower Guitar 2 dB', 'protect'],
        ['lower Guitar 2 dB, protecting the Vocals', 'protecting'],
        ['lower Guitar 2 dB and protect the Vocals', 'protect'],
        ['lower Guitar 2 dB; please protect the Vocals', 'protect'],
        ['lower Guitar 2 dB while protecting the Vocals', 'protecting'],
    ])('detects clause-opening protect in "%s" at the exact verb index', (prompt, verb) => {
        expect(hasTrackControlRestriction(prompt)).toBe(true);
        expect(findTrackControlRestrictionStarts(prompt)).toEqual([prompt.indexOf(verb)]);
    });

    it.each(EXTENDED_CLOSED_VERBS.flatMap((verb) => ALL_CLOSERS.map((closer) => [verb, closer] as const)))(
        'detects clause-opening %s with closer "%s"',
        (verb, closer) => {
            const prompt = `lower Guitar 2 dB, ${verb} Bass ${closer}`;

            expect(hasTrackControlRestriction(prompt)).toBe(true);
            expect(findTrackControlRestrictionStarts(prompt)).toEqual([prompt.indexOf(verb)]);
        }
    );

    it('detects clause-opening hold/maintain followed by comma or conjunction after a held closer', () => {
        for (const prompt of [
            'maintain Bass safe, lower Guitar 2 dB',
            'maintain Bass safe and lower Guitar 2 dB',
            'hold Drums locked; lower Guitar 2 dB',
            'holding Drums fixed while lowering Guitar 2 dB',
            'maintain Bass completely unchanged and lower Guitar 2 dB',
        ]) {
            expect(hasTrackControlRestriction(prompt)).toBe(true);
            expect(findTrackControlRestrictionStarts(prompt)).toEqual([0]);
        }
    });

    it.each([
        'set the hold to 20 ms',
        'set the Vocals Gate hold to 20 ms',
        'set the Vocals Gate hold to fixed and turn the Guitar down 3 dB',
        'set the hold to fixed',
        'maintain the groove',
        'maintain safe headroom',
        'maintain locked timing',
        'maintain fixed levels',
        'hold the note for two bars',
        'hold Drums locked to the grid, lower Guitar 2 dB',
        'turn the Guitar down 2 dB to maintain safe headroom',
        'add a limiter to protect the Drums',
        'add a limiter protecting the Drums',
        'turn down all tracks and hold Drums',
        'turn down all tracks and maintain Drums',
    ])('does not false-trigger on "%s"', (prompt) => {
        expect(hasTrackControlRestriction(prompt)).toBe(false);
        expect(findTrackControlRestrictionStarts(prompt)).toEqual([]);
    });

    it.each([
        ['set the Vocals Gate hold to 20 ms and leave the threshold unchanged', 'leave'],
        ['keep the hold unchanged and turn the Guitar down 3 dB', 'keep'],
    ])('records only the real protection verb start in "%s"', (prompt, verb) => {
        expect(hasTrackControlRestriction(prompt)).toBe(true);
        expect(findTrackControlRestrictionStarts(prompt)).toEqual([prompt.indexOf(verb)]);
    });
});

describe('refinementProtectionForms shared protection verbs', () => {
    const scope = {
        candidates: refinementRequestReading.candidates(context),
        pendingIds: new Set([guitarTrack.id]),
    };

    const refinementClosers = ALL_CLOSERS.filter((closer) => closer !== 'intact' && closer !== 'as they are');

    it.each(ALL_VERBS.flatMap((verb) => refinementClosers.map((closer) => [verb, closer] as const)))(
        'reads "%s the bass %s" identically to keep',
        (verb, closer) => {
            expect(refinementProtectionForms.read(`${verb} the bass ${closer}`, scope)).toEqual({
                kind: 'protects',
                ids: [bassTrack.id],
                leaveAlone: false,
            });
        }
    );

    it.each(ALL_VERBS)('reads "%s everything else" as rest-of-mix', (verb) => {
        expect(refinementProtectionForms.read(`${verb} everything else`, scope)).toEqual({ kind: 'rest' });
        expect(refinementProtectionForms.readsRestOfMix(`${verb} everything else`)).toBe(true);
    });

    it.each([
        'maintain the groove',
        'hold the note for two bars',
        'set the hold to 20 ms',
        'add a limiter to protect the drums',
        'add a limiter protecting the drums',
    ])('returns null for "%s"', (words) => {
        expect(refinementProtectionForms.read(words, scope)).toBeNull();
    });
});

describe('trackControlProtectionSpans', () => {
    const tracks = [guitarTrack, vocalsTrack, drumsTrack, bassTrack];

    it.each(ALL_VERBS)('recognizes %s as a track-control protection verb', (verb) => {
        expect(isTrackControlProtectionVerb(`${verb} drums`)).toBe(true);
    });

    it.each([
        ['mute Guitar and hold Drums unchanged', 'mute Guitar and'],
        ['mute Guitar and maintain Bass unchanged', 'mute Guitar and'],
        ['mute Guitar, protecting Vocals', 'mute Guitar,'],
        ['mute Guitar and protect Vocals', 'mute Guitar and'],
    ])('strips clause-opening protection span from "%s"', (prompt, expected) => {
        expect(stripTrackControlProtectionSpans(prompt, tracks)).toBe(expected);
    });

    it.each([
        'set the gate hold to fixed and turn the Guitar down 3 dB',
        'set the hold to 20 ms and mute Guitar',
        'turn the Guitar down 2 dB to maintain safe headroom',
        'add a limiter to protect the Drums',
        'add a limiter protecting the Drums',
    ])('preserves ordinary phrasing untouched in "%s"', (prompt) => {
        expect(stripTrackControlProtectionSpans(prompt, tracks)).toBe(prompt);
    });

    it('requires a closing word for hold and maintain qualifiers', () => {
        expect(isTrackControlProtectionQualifier('hold Drums unchanged', tracks)).toBe(true);
        expect(isTrackControlProtectionQualifier('maintain Bass as it was', tracks)).toBe(true);
        expect(isTrackControlProtectionQualifier('protect Vocals', tracks)).toBe(true);
        expect(isTrackControlProtectionQualifier('hold Drums', tracks)).toBe(false);
        expect(isTrackControlProtectionQualifier('maintain Bass', tracks)).toBe(false);
    });
});

describe('clipProtectionReading shared protection verbs', () => {
    it.each(
        ['hold', 'holding', 'maintain', 'maintaining', 'protect', 'protecting'].flatMap((verb) =>
            ALL_CLOSERS.map((closer) => [verb, closer] as const)
        )
    )('protects clip Lead with %s ... %s', (verb, closer) => {
        const prompt = `${verb} clip Lead ${closer} and lower Guitar 2 dB`;
        expect(clipProtectionReading.read(prompt, context)).toEqual({
            clips: [{ id: leadClip.id, name: leadClip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it('handles intensifiers on closed extended clip protections', () => {
        expect(
            clipProtectionReading.read('hold clip Lead completely unchanged and lower Guitar 2 dB', context)
        ).toEqual({
            clips: [{ id: leadClip.id, name: leadClip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it.each([
        ['protect clip Lead and lower Guitar 2 dB', leadClip],
        ['protecting clip Lead, lower Guitar 2 dB', leadClip],
        ['preserve clip Lead and rename clip Riff to Hook', leadClip],
        ['preserving clip Lead, rename clip Riff to Hook', leadClip],
        ['lower Guitar 2 dB, preserve clip Lead, please', leadClip],
        ['protect the Riff clip and lower Guitar 2 dB', riffClip],
        ['preserve the Riff clip and lower Guitar 2 dB', riffClip],
    ])('protects the clip named by plain protection "%s"', (prompt, clip) => {
        expect(clipProtectionReading.read(prompt, context)).toEqual({
            clips: [{ id: clip.id, name: clip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it.each([
        ['protect clip Missing and lower Guitar 2 dB', 'clip Missing'],
        ['preserve clip Missing and rename clip Riff to Hook', 'clip Missing'],
    ])('marks unresolved plain clip protection "%s" incomplete', (prompt, unresolved) => {
        const reading = clipProtectionReading.read(prompt, context);
        expect(reading.clips).toEqual([]);
        expect(reading.complete).toBe(false);
        expect(reading.unresolvedMembers.map((member) => member.text)).toEqual([unresolved]);
    });

    it('keeps plain protect beside a closed keep protection', () => {
        expect(clipProtectionReading.read('protect clip Lead and keep clip Riff unchanged', context)).toEqual({
            clips: [
                { id: leadClip.id, name: leadClip.name },
                { id: riffClip.id, name: riffClip.name },
            ],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it.each([
        'protect the Vocals, lower Guitar 2 dB',
        'rename clip Riff to Hook and protect the Vocals',
        'protect the headroom',
        'preserve the groove',
        'lower Guitar 2 dB and protect the Vocals to be safe',
        'protect the Vocals and have the Bass locked, lower Guitar 2 dB',
        'set the hold to 20 ms',
        'maintain the groove',
        'maintain safe headroom',
        'hold the note for two bars',
        'turn the Guitar down 2 dB to maintain safe headroom',
        'add a limiter to protect the Drums',
        'add a limiter protecting the Drums',
    ])('reads "%s" as complete with no protected clips', (prompt) => {
        expect(clipProtectionReading.read(prompt, context)).toEqual({
            clips: [],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it('reads "the hold" as a member rather than flagging an empty protection clause', () => {
        expect(clipProtectionReading.read('keep the hold unchanged and turn the Guitar down 3 dB', context)).toEqual({
            clips: [],
            complete: false,
            unresolvedMembers: [{ start: 5, end: 13, text: 'the hold' }],
        });
    });

    it.each(['hold unchanged', 'maintain unchanged', 'protect unchanged'])(
        'flags empty extended protection "%s" incomplete',
        (prompt) => {
            expect(clipProtectionReading.read(prompt, context).complete).toBe(false);
        }
    );

    it('does not let an unclosed extended verb swallow a later closed protection', () => {
        expect(clipProtectionReading.read('hold Lead and keep Riff unchanged', context)).toEqual({
            clips: [{ id: riffClip.id, name: riffClip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });
});
