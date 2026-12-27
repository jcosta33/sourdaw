import { CHORD_QUALITIES, MIN_CHORD_DURATION_BEATS } from '#/utils/chordVocabulary';

import { CHORD_QUALITY_PHRASES, PITCH_CLASS_NAMES } from './chordNameWords';

import type { ExecutableAppActionDescriptor } from './sharedDescriptorParts';

/**
 * The chord track is the project's harmonic reference, never a clip's notes. Only the add reaches the
 * agent, and every chord part is read from the request's own chord clause, never defaulted.
 */
export const chordTrackDescriptors = [
    {
        actionType: 'addChordEvent',
        risk: 'bounded-reversible',
        description: 'Add one chord to the project chord track at an explicit beat or bar.',
        // An intent phrase claims a clause for its command in the shared catalog, even where "chord" opens a
        // name ("add a chord bus"). The chord call reads its own clause, so these phrases only select the tool.
        intentPhrases: ['add chord event'],
        selectionPhrases: ['add chord', 'add a chord', 'insert chord', 'insert a chord', 'place a chord'],
        targetRules: [],
        valueRules: [
            { argument: 'root', kind: 'pitch-class', names: PITCH_CLASS_NAMES },
            { argument: 'quality', kind: 'chord-quality', phrases: CHORD_QUALITY_PHRASES },
            { argument: 'beat', kind: 'chord-beat' },
            { argument: 'duration', kind: 'chord-length' },
        ],
        parameters: {
            properties: {
                beat: { type: 'number', minimum: 0, description: 'Chord start in beats (bar 1 = beat 0)' },
                root: {
                    type: 'integer',
                    minimum: 0,
                    maximum: 11,
                    description: 'Root pitch class, C = 0 through B = 11',
                },
                quality: { type: 'string', enum: [...CHORD_QUALITIES], description: 'Chord quality' },
                duration: {
                    type: 'number',
                    minimum: MIN_CHORD_DURATION_BEATS,
                    description: 'Chord length in beats, at least 0.25; omit unless the request states a length',
                },
            },
            required: ['beat', 'root', 'quality'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const chordTrackMutationIdentityRulesByType = {
    // Adds at distinct beats compose; two adds at one beat refuse instead of stacking two chords.
    addChordEvent: [{ arguments: [{ argument: 'beat' }], resourceFamily: 'chord-event' }],
} as const;

export const chordTrackMutationIdempotenceByType = { addChordEvent: false } as const;
