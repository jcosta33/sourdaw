import type { ExecutableAppActionDescriptor } from './sharedDescriptorParts';

/** Chord-track edits change the project's harmonic reference, never a clip's notes. */
export const chordTrackDescriptors = [
    {
        actionType: 'clearChordTrack',
        risk: 'destructive-reversible',
        description: 'Remove every chord from the project chord track.',
        intentPhrases: ['clear chord track', 'clear the chord track', 'remove all chords', 'delete all chords'],
        targetRules: [],
        timePhrases: [],
        figures: [],
        parameters: { properties: {}, required: [] },
    },
    {
        actionType: 'toggleChordTrack',
        risk: 'bounded-reversible',
        description: 'Turn the project chord track on or off without changing its chords.',
        intentPhrases: ['enable chord track', 'disable chord track', 'turn on chord track', 'turn off chord track'],
        targetRules: [],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable chord track', 'turn on chord track'],
                falsePhrases: ['disable chord track', 'turn off chord track'],
            },
        ],
        timePhrases: [],
        figures: [],
        parameters: {
            properties: {
                enabled: { type: 'boolean', description: 'true=enable the chord track, false=disable it' },
            },
            required: ['enabled'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];
