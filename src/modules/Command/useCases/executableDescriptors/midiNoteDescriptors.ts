import { ADD_NOTES_MAX_NOTES_PER_COMMAND, MIDI_NOTE_MIN_DURATION_BEATS } from '#/utils/midiNoteBatchLimits';

import { editMidiNotesCommand } from '../../models/EditMidiNotesCommand';

import { CLIP_MUTATION_IDENTITY, CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY } from './clipDescriptors';
import {
    createParentTrackResourceReferenceIdentity,
    type ExecutableAppActionDescriptor,
    type ExecutableAppActionTargetRule,
    NO_MUTATION_IDENTITY,
} from './sharedDescriptorParts';

const editableMidiClipTargetRules = [
    { argument: 'clipId', capability: 'editable-midi-clip' },
] as const satisfies readonly ExecutableAppActionTargetRule[];

const writableMidiClipTargetRules = [
    { argument: 'clipId', capability: 'writable-midi-clip' },
] as const satisfies readonly ExecutableAppActionTargetRule[];

const WRITABLE_MIDI_CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY = createParentTrackResourceReferenceIdentity([
    'writable-midi-clip',
]);
const ADD_NOTES_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'clipId' }], resourceFamily: 'clip' },
    ...WRITABLE_MIDI_CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
const MIDI_ARTICULATION_COPY_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'targetClipId' }], resourceFamily: 'clip' },
    {
        arguments: [{ argument: 'sourceClipId' }],
        destructive: false,
        resourceFamily: 'clip',
        resourceReferenceOnly: true,
    },
    ...CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
/** An extraction reads its source clip and writes only the groove pool, never the clip. */
const GROOVE_EXTRACTION_MUTATION_IDENTITY = [
    {
        arguments: [{ argument: 'clipId' }],
        destructive: false,
        resourceFamily: 'clip',
        resourceReferenceOnly: true,
    },
    ...CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;

/** MIDI note editing commands. */
export const midiNoteDescriptors = [
    {
        actionType: 'addNotes',
        risk: 'bounded-reversible',
        description: 'Add one or more MIDI notes to one unlocked MIDI clip.',
        intentPhrases: ['add notes', 'add midi notes'],
        targetRules: writableMidiClipTargetRules,
        materializedArgumentsValidation: 'owner-required',
        parameters: {
            properties: {
                clipId: { type: 'string' },
                notes: {
                    type: 'array',
                    minItems: 1,
                    maxItems: ADD_NOTES_MAX_NOTES_PER_COMMAND,
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            pitch: { type: 'number', minimum: 0, maximum: 127 },
                            startBeat: { type: 'number', minimum: 0 },
                            duration: { type: 'number', minimum: MIDI_NOTE_MIN_DURATION_BEATS },
                            velocity: { type: 'number', minimum: 1, maximum: 127 },
                        },
                        required: ['pitch', 'startBeat', 'duration'],
                    },
                },
            },
            required: ['clipId', 'notes'],
        },
    },
    editMidiNotesCommand,
    {
        actionType: 'quantizeNotes',
        risk: 'destructive-reversible',
        description: 'Snap every note in one MIDI clip to an explicit beat grid.',
        intentPhrases: ['quantize notes', 'quantize midi', 'snap midi notes'],
        targetRules: editableMidiClipTargetRules,
        valueRules: [{ argument: 'gridSize', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
                gridSize: { type: 'number', description: 'Beat grid greater than 0 and at most 64' },
            },
            required: ['clipId', 'gridSize'],
        },
    },
    {
        actionType: 'removeShortMidiOverlaps',
        risk: 'broad-reversible',
        description:
            'Remove only same-pitch/channel MIDI note overlaps strictly below an explicit millisecond threshold in one selected clip.',
        intentPhrases: ['shorten overlaps', 'remove short midi overlaps', 'shorten midi overlaps'],
        targetRules: editableMidiClipTargetRules,
        valueRules: [
            {
                argument: 'maximumOverlapMs',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Application-admitted selected MIDI clip ID' },
                maximumOverlapMs: {
                    type: 'number',
                    exclusiveMinimum: 0,
                    maximum: 1_000,
                    description: 'Strict millisecond overlap ceiling; equality is preserved',
                },
            },
            required: ['clipId', 'maximumOverlapMs'],
        },
    },
    {
        actionType: 'arpeggiate',
        risk: 'broad-reversible',
        description:
            'Add one application-projected offbeat arpeggio to an exact selected chord clip while preserving its source notes and chord boundaries.',
        intentPhrases: ['add a syncopated arpeggio'],
        targetRules: editableMidiClipTargetRules,
        valueRules: [],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Application-admitted selected MIDI chord clip ID' },
                pattern: { type: 'string', enum: ['up'] },
                rate: { type: 'number', enum: [8], description: 'Exact eighth-note rate' },
                octaves: { type: 'number', enum: [1], description: 'Preserve the absolute source voicing' },
                gate: { type: 'number', enum: [50], description: 'Half-step gate percentage' },
            },
            required: ['clipId', 'pattern', 'rate', 'octaves', 'gate'],
        },
    },
    {
        actionType: 'createDrumPreviewBranches',
        risk: 'broad-reversible',
        description:
            'Create exactly three app-owned preview branches for one admitted eight-bar drum section while preserving Kick and varying only Snare and Hi-Hat programming.',
        intentPhrases: ['create three drum arrangement candidates', 'create drum preview branches'],
        targetRules: [],
        valueRules: [],
        parameters: {
            properties: {
                sectionId: { type: 'string', description: 'Exact application-admitted eight-bar section ID' },
                candidateCount: { type: 'number', enum: [3], description: 'Exactly three candidates' },
                varyingRoles: {
                    type: 'array',
                    items: { type: 'string', enum: ['snare', 'hi-hat'] },
                    minItems: 2,
                    maxItems: 2,
                    uniqueItems: true,
                    description: 'Exact mutable drum roles, ordered Snare then Hi-Hat',
                },
            },
            required: ['sectionId', 'candidateCount', 'varyingRoles'],
        },
    },
    {
        actionType: 'copyMidiArticulations',
        risk: 'broad-reversible',
        description: 'Copy only per-note articulation between one exact pair of structurally matched MIDI clips.',
        intentPhrases: ['copy articulation', 'copy midi articulation', 'transfer articulation'],
        targetRules: [
            {
                argument: 'sourceClipId',
                capability: 'editable-midi-clip',
                promptRole: 'source',
            },
            {
                argument: 'targetClipId',
                capability: 'editable-midi-clip',
                promptRole: 'destination',
                distinctFrom: 'sourceClipId',
            },
        ],
        valueRules: [],
        parameters: {
            properties: {
                sourceClipId: { type: 'string', description: 'Application-admitted source MIDI clip ID' },
                targetClipId: { type: 'string', description: 'Application-admitted target MIDI clip ID' },
            },
            required: ['sourceClipId', 'targetClipId'],
        },
    },
    {
        actionType: 'extractGroove',
        risk: 'bounded-reversible',
        description:
            "Extract the timing and velocity feel of one MIDI clip into a new groove template in the project's groove pool, named after the clip; the clip itself does not change.",
        intentPhrases: [
            'extract groove',
            'extract the groove',
            'extract a groove',
            'capture the groove',
            'make a groove template',
            'create a groove template',
        ],
        targetRules: editableMidiClipTargetRules,
        valueRules: [],
        materializedArgumentsValidation: 'owner-required',
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing MIDI clip ID whose notes carry the groove' },
                subdivision: {
                    type: 'string',
                    enum: ['1/8', '1/16', '1/32', '1/16T'],
                    description: 'Grid the groove is measured against; defaults to 1/16',
                },
            },
            required: ['clipId'],
        },
    },
    {
        actionType: 'applyGroove',
        risk: 'bounded-reversible',
        description:
            "Assign one groove template from the project's groove pool to one unlocked MIDI clip on an unfrozen track, so its notes play with the template's timing and velocity feel; the stored notes do not change and the clip's previous groove is restored on undo.",
        intentPhrases: ['apply groove', 'apply the groove', 'apply a groove', 'groove the clip', 'add swing from'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip', allowBatchLocal: false }],
        valueRules: [],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing MIDI clip ID that has notes' },
                grooveId: {
                    type: 'string',
                    description:
                        "Groove template ID read from project.discover domain 'groove', or the ID an earlier extractGroove in this batch creates (a clip's first extraction is groove-<clipId>-v1; a re-extraction takes the next free groove-<clipId>-vN)",
                },
                amount: {
                    type: 'number',
                    minimum: 0,
                    maximum: 1,
                    description:
                        "Groove strength, from 0 (no effect) through 1 (the full template), scaling the template's timing and velocity offsets together; defaults to 1",
                },
            },
            required: ['clipId', 'grooveId'],
        },
    },
    {
        actionType: 'transposeNotes',
        risk: 'broad-reversible',
        description: 'Transpose every note in one MIDI clip by an explicit semitone delta.',
        intentPhrases: ['transpose notes', 'transpose midi', 'shift midi notes', 'shift notes'],
        targetRules: editableMidiClipTargetRules,
        valueRules: [{ argument: 'semitones', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
                semitones: { type: 'integer', description: 'Non-zero semitone delta from -127 through 127' },
            },
            required: ['clipId', 'semitones'],
        },
    },
    {
        actionType: 'invertNotes',
        risk: 'broad-reversible',
        description: 'Invert every pitch in one MIDI clip around its current pitch range.',
        intentPhrases: [
            'invert midi notes',
            'invert the midi notes',
            'invert notes',
            'invert the notes',
            'mirror midi pitches',
        ],
        targetRules: editableMidiClipTargetRules,
        valueRules: [],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
            },
            required: ['clipId'],
        },
    },
    {
        actionType: 'retrogradeNotes',
        risk: 'broad-reversible',
        description: 'Reverse every note in one MIDI clip across its current time range.',
        intentPhrases: [
            'retrograde midi notes',
            'retrograde the midi notes',
            'retrograde notes',
            'retrograde the notes',
            'reverse midi notes',
        ],
        targetRules: editableMidiClipTargetRules,
        valueRules: [],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
            },
            required: ['clipId'],
        },
    },
    {
        actionType: 'quantizeNoteLengths',
        risk: 'destructive-reversible',
        description: 'Snap every note duration in one MIDI clip to an explicit beat grid.',
        intentPhrases: ['quantize note lengths', 'quantize midi note lengths', 'snap midi note lengths'],
        targetRules: editableMidiClipTargetRules,
        valueRules: [{ argument: 'gridSize', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
                gridSize: {
                    type: 'number',
                    minimum: 0.03125,
                    maximum: 64,
                    description: 'Beat grid from 0.03125 through 64',
                },
            },
            required: ['clipId', 'gridSize'],
        },
    },
    {
        actionType: 'scaleAllVelocities',
        risk: 'broad-reversible',
        description: 'Scale every note velocity in one MIDI clip by an explicit factor.',
        intentPhrases: ['scale midi velocities', 'scale note velocities', 'multiply midi velocities'],
        targetRules: editableMidiClipTargetRules,
        valueRules: [
            {
                argument: 'factor',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                scale: 'percentage-only',
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
                factor: {
                    type: 'number',
                    exclusiveMinimum: 0,
                    maximum: 16,
                    description: 'Velocity factor greater than 0 and at most 16, excluding 1',
                },
            },
            required: ['clipId', 'factor'],
        },
    },
    {
        actionType: 'setAllVelocities',
        risk: 'destructive-reversible',
        description: 'Set every note velocity in one MIDI clip to an explicit MIDI value.',
        intentPhrases: ['set midi velocities', 'set note velocities', 'set all velocities'],
        targetRules: editableMidiClipTargetRules,
        valueRules: [{ argument: 'velocity', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
                velocity: {
                    type: 'integer',
                    minimum: 1,
                    maximum: 127,
                    description: 'MIDI velocity from 1 through 127',
                },
            },
            required: ['clipId', 'velocity'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const midiNoteMutationIdentityRulesByType = {
    addNotes: ADD_NOTES_MUTATION_IDENTITY,
    editMidiNotes: ADD_NOTES_MUTATION_IDENTITY,
    quantizeNotes: CLIP_MUTATION_IDENTITY,
    removeShortMidiOverlaps: CLIP_MUTATION_IDENTITY,
    arpeggiate: CLIP_MUTATION_IDENTITY,
    createDrumPreviewBranches: NO_MUTATION_IDENTITY,
    copyMidiArticulations: MIDI_ARTICULATION_COPY_MUTATION_IDENTITY,
    extractGroove: GROOVE_EXTRACTION_MUTATION_IDENTITY,
    applyGroove: CLIP_MUTATION_IDENTITY,
    transposeNotes: CLIP_MUTATION_IDENTITY,
    invertNotes: CLIP_MUTATION_IDENTITY,
    retrogradeNotes: CLIP_MUTATION_IDENTITY,
    quantizeNoteLengths: CLIP_MUTATION_IDENTITY,
    scaleAllVelocities: CLIP_MUTATION_IDENTITY,
    setAllVelocities: CLIP_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const midiNoteMutationIdempotenceByType = {
    addNotes: false,
    editMidiNotes: false,
    quantizeNotes: false,
    removeShortMidiOverlaps: false,
    arpeggiate: false,
    createDrumPreviewBranches: false,
    copyMidiArticulations: false,
    extractGroove: true,
    applyGroove: true,
    transposeNotes: false,
    invertNotes: false,
    retrogradeNotes: false,
    quantizeNoteLengths: false,
    scaleAllVelocities: false,
    setAllVelocities: true,
} as const;
