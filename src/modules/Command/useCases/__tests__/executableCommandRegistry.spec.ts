import { describe, expect, it } from 'vitest';

import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { getDrumPreviewBranchHandlers } from '#/modules/CrdtDocument/useCases';
import { getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import {
    CLIP_GAIN_LAW,
    CLIP_MAX_GAIN,
    describeLevelLawDb,
    FADER_GAIN_RANGE_DESCRIPTION,
    FADER_MAX_GAIN_LABEL,
    METRONOME_LEVEL_LAW,
    SEND_LEVEL_LAW,
    TRACK_FADER_LAW,
    VCA_LEVEL_LAW,
} from '#/utils/audioLevelLaw';
import {
    ADD_NOTES_MAX_NOTES_PER_COMMAND,
    MIDI_NOTE_EDIT_MAX_OPERATIONS,
    MIDI_NOTE_MIN_DURATION_BEATS,
} from '#/utils/midiNoteBatchLimits';

import { CHORD_QUALITY_PHRASES, PITCH_CLASS_NAMES } from '../executableDescriptors/chordNameWords';
import { getAppActionExecutionPolicy } from '../getAppActionExecutionPolicy';
import { getExecutableAppActionGroundingCatalog } from '../getExecutableAppActionGroundingCatalog';
import { getExecutableAppActionGroundingRules } from '../getExecutableAppActionGroundingRules';
import { getExecutableAppActionIntentCatalog } from '../getExecutableAppActionIntentCatalog';
import { getExecutableAppActionToolSchemas } from '../getExecutableAppActionToolSchemas';
import { getExecutableCommandRegistrations } from '../getExecutableCommandRegistrations';
import { selectExecutableAppActionToolSchemasForPrompt } from '../selectExecutableAppActionToolSchemasForPrompt';

type ExpectedCommandArgs = [string, string, Record<string, unknown>, string[], string, boolean];

function expectedCommand(...args: ExpectedCommandArgs) {
    const [name, description, properties, required, risk, requiresConfirmation] = args;
    return [name, description, properties, required, false, 'explicit', risk, requiresConfirmation] as const;
}

const TIME_RANGE_PROPERTY = {
    type: 'object',
    additionalProperties: false,
    description:
        'Exactly one form: section (barsBefore: bars ending where it starts); startBar with endBar; or startBeat with endBeat. Bars count from 1 through the project meter.',
    properties: {
        section: {
            type: 'string',
            description:
                'Existing section name, optionally with an ordinal among sections of that name: "Chorus", "Chorus 2", "the second chorus", "the last verse"',
        },
        barsBefore: { type: 'integer', minimum: 1 },
        startBar: { type: 'integer', minimum: 1, description: 'First bar of the range' },
        endBar: { type: 'integer', minimum: 1, description: 'Last bar of the range, inclusive' },
        startBeat: { type: 'number', minimum: 0, description: 'Range start, in beats' },
        endBeat: { type: 'number', exclusiveMinimum: 0, description: 'Range end, in beats, exclusive' },
    },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NOTE_EDIT_FIELDS = {
    pitch: { type: 'integer', minimum: 0, maximum: 127 },
    startBeat: { type: 'number', minimum: 0 },
    duration: { type: 'number', minimum: MIDI_NOTE_MIN_DURATION_BEATS },
    velocity: { type: 'integer', minimum: 1, maximum: 127 },
};

const EXPECTED_COMMANDS = [
    expectedCommand(
        'importStemSet',
        'Classify one exact application-selected stem set for application-owned tempo alignment, naming, grouping, and starting mix.',
        {
            selectionId: { type: 'string', description: 'Exact application-owned selected-file set ID' },
            groupName: { type: 'string', minLength: 1, maxLength: 80 },
            stems: {
                type: 'array',
                minItems: 2,
                maxItems: 32,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        stemId: { type: 'string' },
                        role: {
                            type: 'string',
                            enum: [
                                'kick',
                                'snare',
                                'hi-hat',
                                'tom',
                                'percussion',
                                'bass',
                                'guitar-left',
                                'guitar-right',
                                'keys',
                                'synth',
                                'lead-vocal',
                                'backing-vocal',
                                'fx',
                                'other',
                            ],
                        },
                    },
                    required: ['stemId', 'role'],
                },
            },
        },
        ['selectionId', 'groupName', 'stems'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'addTrack',
        'Create a new track in the session.',
        {
            name: {
                type: 'string',
                description:
                    'Display name (e.g. "Kick", "Vocals", "Synth Pad"). Omit it to name the track by its kind and the next free number.',
            },
            kind: { type: 'string', enum: ['audio', 'midi', 'folder'], description: 'Track type' },
            binding: {
                type: 'string',
                pattern: '^[a-z][a-z0-9-]{0,63}$',
                description: 'Optional plan-local name. Later calls may target this newly created track as $<binding>.',
            },
        },
        ['kind'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'createBus',
        'Create a new bus track in the session.',
        {
            name: { type: 'string', description: 'Display name for the new bus track' },
            binding: {
                type: 'string',
                pattern: '^[a-z][a-z0-9-]{0,63}$',
                description: 'Optional plan-local name. Later calls may target this newly created bus as $<binding>.',
            },
        },
        ['name'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'removeTrack',
        'Delete a track and its project-owned contents.',
        { trackId: { type: 'string', description: 'Existing non-master track ID' } },
        ['trackId'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'addClip',
        'Create one empty MIDI clip on an existing MIDI track over an explicit beat range.',
        {
            trackId: { type: 'string', description: 'Existing MIDI track ID' },
            startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute start beat' },
            endBeat: { type: 'number', minimum: 0, description: 'Absolute end beat, strictly after startBeat' },
            name: { type: 'string', description: 'Explicit clip name' },
            binding: {
                type: 'string',
                pattern: '^[a-z][a-z0-9-]{0,63}$',
                description: 'Optional plan-local name. Later calls may target this newly created clip as $<binding>.',
            },
        },
        ['trackId', 'startBeat', 'endBeat', 'name'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'duplicateClip',
        'Duplicate an existing clip immediately after itself.',
        { clipId: { type: 'string', description: 'Existing clip ID' } },
        ['clipId'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'duplicateClipToNextBar',
        'Duplicate an existing clip at the next bar boundary.',
        { clipId: { type: 'string', description: 'Existing clip ID' } },
        ['clipId'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'removeClip',
        'Delete a clip and its project-owned MIDI data.',
        { clipId: { type: 'string', description: 'Existing unlocked clip ID' } },
        ['clipId'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'moveClip',
        'Move one unlocked clip to an absolute beat on an existing clip-host track.',
        {
            clipId: { type: 'string', description: 'Existing unlocked clip ID' },
            trackId: { type: 'string', description: 'Existing destination track ID that accepts clips' },
            startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute destination beat' },
        },
        ['clipId', 'trackId', 'startBeat'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'splitClip',
        "Split one unlocked clip at an explicit absolute beat inside the clip. Audio clips split at the nearest zero crossing when the clip's audio buffer is available; otherwise they split at the requested beat.",
        {
            clipId: { type: 'string', description: 'Existing unlocked clip ID' },
            beat: {
                type: 'number',
                minimum: 0,
                description:
                    'Absolute beat strictly inside the clip; audio uses the nearest zero crossing when the audio buffer is available, otherwise the requested beat',
            },
        },
        ['clipId', 'beat'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'renameClip',
        'Rename an existing clip.',
        { clipId: { type: 'string' }, name: { type: 'string' } },
        ['clipId', 'name'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'trimClipStart',
        'Trim the start of an existing clip to an absolute beat.',
        { clipId: { type: 'string' }, newStartBeat: { type: 'number', description: 'Absolute beat' } },
        ['clipId', 'newStartBeat'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'trimClipEnd',
        'Trim the end of an existing clip to an absolute beat.',
        { clipId: { type: 'string' }, newEndBeat: { type: 'number', description: 'Absolute beat' } },
        ['clipId', 'newEndBeat'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'nudgeClip',
        'Move an existing clip by an explicit number of beats.',
        {
            clipId: { type: 'string' },
            beats: { type: 'number', description: 'Signed beat delta' },
        },
        ['clipId', 'beats'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'slipClipContent',
        "Slip an existing clip's content by setting its content offset in beats without moving the clip's boundaries.",
        {
            clipId: { type: 'string' },
            clipType: { type: 'string', enum: ['audio', 'midi'], description: 'Which content offset to slide' },
            offset: { type: 'number', description: 'New content offset in beats' },
        },
        ['clipId', 'clipType', 'offset'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'drawClip',
        'Create one new empty clip with an explicit type and beat range on an existing clip-host track.',
        {
            trackId: { type: 'string', description: 'Existing clip-host track ID' },
            startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute start beat' },
            endBeat: { type: 'number', minimum: 0, description: 'Absolute end beat, strictly after startBeat' },
            name: { type: 'string', description: 'Clip display name' },
            type: { type: 'string', enum: ['audio', 'midi'], description: 'Clip type matching the track kind' },
        },
        ['trackId', 'startBeat', 'endBeat', 'name', 'type'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'duplicateClipAt',
        'Duplicate an existing clip to an explicit destination track and absolute start beat.',
        {
            clipId: { type: 'string', description: 'Existing clip ID' },
            destinationTrackId: { type: 'string', description: 'Destination track ID' },
            startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute start beat' },
        },
        ['clipId', 'destinationTrackId', 'startBeat'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'createPatternInstance',
        'Place a linked instance of an existing MIDI clip on an existing unfrozen MIDI track at an absolute start beat; the instance starts with the source clip notes and stays linked to it.',
        {
            sourceClipId: { type: 'string', description: 'Existing MIDI clip ID to instance' },
            targetTrackId: { type: 'string', description: 'Existing unfrozen MIDI track ID to host the instance' },
            startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute start beat' },
        },
        ['sourceClipId', 'targetTrackId', 'startBeat'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'detachPatternInstance',
        'Break the link between a pattern instance and its parent pattern so the clip becomes an independent MIDI clip; a clip with no link is left as it is.',
        { clipId: { type: 'string', description: 'Existing unlocked pattern instance clip ID' } },
        ['clipId'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'reverseClip',
        'Reverse one unlocked audio clip so it plays back to front, mirroring its fades and offset; undo restores the original audio.',
        { clipId: { type: 'string', description: 'Existing unlocked audio clip ID' } },
        ['clipId'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'moveClips',
        'Move several existing clips to explicit tracks and absolute start beats in one step.',
        {
            moves: {
                type: 'array',
                description: 'One target placement per clip',
                items: {
                    type: 'object',
                    properties: {
                        clipId: { type: 'string', description: 'Existing clip ID' },
                        trackId: { type: 'string', description: 'Destination track ID' },
                        startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute start beat' },
                    },
                    required: ['clipId', 'trackId', 'startBeat'],
                },
            },
        },
        ['moves'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setClipGain',
        `Set clip volume in decibels. Exactly one of gainDb, deltaDb, or gain. ${describeLevelLawDb(CLIP_GAIN_LAW)}.`,
        {
            clipId: { type: 'string' },
            gainDb: { type: 'number', description: `Absolute level. ${describeLevelLawDb(CLIP_GAIN_LAW)}` },
            deltaDb: {
                type: 'number',
                description: `Change relative to the clip's current gain, in decibels (negative is quieter). The result must land within ${describeLevelLawDb(CLIP_GAIN_LAW)}`,
            },
            gain: {
                type: 'number',
                description: `Deprecated linear amplitude; prefer gainDb (absolute dB) or deltaDb (relative dB). 0.0 to ${String(CLIP_MAX_GAIN)}`,
            },
        },
        ['clipId'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'muteClip',
        'Mute or unmute an existing clip.',
        {
            clipId: { type: 'string', description: 'Existing unlocked clip ID' },
            muted: { type: 'boolean', description: 'true=mute, false=unmute' },
        },
        ['clipId', 'muted'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setClipColor',
        'Color-code an existing clip for visual organization.',
        {
            clipId: { type: 'string', description: 'Existing unlocked clip ID' },
            color: { type: 'string', description: 'Six-digit hexadecimal color (for example #ff5500)' },
        },
        ['clipId', 'color'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setClipFade',
        'Set explicit fade-in and fade-out durations on an existing clip.',
        {
            clipId: { type: 'string', description: 'Existing unlocked clip ID' },
            fadeInBeats: {
                type: 'number',
                minimum: 0,
                description: 'Non-negative fade-in duration no longer than half the clip',
            },
            fadeOutBeats: {
                type: 'number',
                minimum: 0,
                description: 'Non-negative fade-out duration no longer than half the clip',
            },
        },
        ['clipId', 'fadeInBeats', 'fadeOutBeats'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'glueClips',
        'Replace exactly two adjacent plain MIDI clips with one reversible glued MIDI clip.',
        {
            clipIds: {
                type: 'array',
                items: { type: 'string' },
                minItems: 2,
                maxItems: 2,
                uniqueItems: true,
                description: 'Exactly two distinct adjacent plain MIDI clip IDs on the same MIDI track',
            },
        },
        ['clipIds'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'quantizeTransients',
        'Cut one unlocked, unlooped audio clip at its detected transients and move each slice so its hit lands on an explicit beat grid, as one reversible edit; gaps left behind stay silent.',
        {
            clipId: { type: 'string', description: 'Existing unlocked, unlooped audio clip ID' },
            gridSize: {
                type: 'number',
                minimum: 0.03125,
                maximum: 4,
                description: 'Quantize grid in beats, from 1/32 through 4 (0.25 is a sixteenth note)',
            },
            strength: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description: 'How far each hit moves toward its grid point, 0 through 1; defaults to 1',
            },
            swing: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description: 'Swing applied to off-beat grid points, 0 through 1; defaults to 0',
            },
            sensitivity: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description: 'Transient detection sensitivity, 0 through 1; defaults to 0.5',
            },
            minConfidence: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description: 'Lowest detection confidence a hit needs to be cut, 0 through 1; defaults to 0',
            },
            startBeat: { type: 'number', description: 'Optional song beat the quantized range starts at' },
            endBeat: {
                type: 'number',
                description: 'Optional song beat the quantized range ends at; later audio stays where it is',
            },
        },
        ['clipId', 'gridSize'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'stripSilence',
        'Replace one unlocked audio clip with one clip per passage that rises above a peak threshold, removing the silence between them, as one reversible edit; the segments keep their source position, gain envelope and clip automation.',
        {
            clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
            threshold: {
                type: 'number',
                minimum: -96,
                maximum: 0,
                description:
                    'Peak level in dBFS below which audio counts as silence, from -96 through 0; defaults to -40',
            },
            minDuration: {
                type: 'number',
                exclusiveMinimum: 0,
                maximum: 16,
                description:
                    'Shortest silence in beats that separates two segments, above 0 through 16; shorter gaps stay inside one segment; defaults to 0.5',
            },
        },
        ['clipId'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'crossfadeClips',
        'Create a crossfade between two distinct unlocked clips.',
        {
            clipAId: { type: 'string', description: 'Existing unlocked source clip ID' },
            clipBId: { type: 'string', description: 'Existing unlocked destination clip ID' },
            durationBeats: {
                type: 'number',
                minimum: 0,
                description: 'Optional non-negative crossfade duration in beats; defaults to 0.5',
            },
        },
        ['clipAId', 'clipBId'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'lockClip',
        'Lock or unlock an existing clip.',
        {
            clipId: { type: 'string', description: 'Existing clip ID' },
            locked: { type: 'boolean', description: 'true=lock, false=unlock' },
        },
        ['clipId', 'locked'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setClipLoop',
        'Enable or disable looping on an existing clip.',
        {
            clipId: { type: 'string', description: 'Existing unlocked clip ID' },
            enabled: { type: 'boolean', description: 'true=enable looping, false=disable looping' },
        },
        ['clipId', 'enabled'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setClipLoopLength',
        'Set the explicit loop length in beats on one existing unlocked audio or MIDI clip without enabling looping or changing clip geometry.',
        {
            clipId: { type: 'string', description: 'Existing unlocked audio or MIDI clip ID' },
            loopLength: {
                type: 'number',
                minimum: 1 / 480,
                description: 'Explicit loop length in beats, at least one project tick',
            },
        },
        ['clipId', 'loopLength'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'normalizeClip',
        'Non-destructively normalize one unlocked audio clip.',
        {
            clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
            mode: {
                type: 'string',
                enum: ['peak', 'rms', 'lufs'],
                description: 'Normalization measurement; defaults to peak',
            },
            targetDb: {
                type: 'number',
                minimum: -60,
                maximum: 0,
                description: 'Optional RMS or LUFS target from -60 through 0 dB; defaults to -14',
            },
        },
        ['clipId'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'setClipStretchMode',
        'Set the playback stretch mode of one unlocked audio clip.',
        {
            clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
            mode: {
                type: 'string',
                enum: ['off', 'repitch', 'timestretch'],
                description: 'Playback stretch mode',
            },
        },
        ['clipId', 'mode'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'setClipStretchRatio',
        'Set the non-destructive time-stretch ratio of one unlocked audio clip.',
        {
            clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
            ratio: {
                type: 'number',
                minimum: 0.25,
                maximum: 4,
                description: 'Time-stretch ratio from 0.25 through 4',
            },
        },
        ['clipId', 'ratio'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'fitClipToBeats',
        'Fit one unlocked audio clip to an explicit duration in beats.',
        {
            clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
            targetBeats: {
                type: 'number',
                exclusiveMinimum: 0,
                description: 'Target clip duration in beats; must be greater than 0',
            },
        },
        ['clipId', 'targetBeats'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'addNotes',
        'Add one or more MIDI notes to one unlocked MIDI clip.',
        {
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
        ['clipId', 'notes'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'editMidiNotes',
        'Edit selected stored notes in one MIDI clip after reading the required musical-content pages. Submit one structured list item with clip-relative beats and the read notes’ stable IDs for patch or delete. Inserts carry only musical values.',
        {
            clipId: { type: 'string' },
            operations: {
                type: 'array',
                minItems: 1,
                maxItems: MIDI_NOTE_EDIT_MAX_OPERATIONS,
                items: {
                    anyOf: [
                        {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                type: { type: 'string', enum: ['patch'] },
                                noteId: { type: 'string' },
                                patch: {
                                    type: 'object',
                                    additionalProperties: false,
                                    properties: NOTE_EDIT_FIELDS,
                                    minProperties: 1,
                                },
                            },
                            required: ['type', 'noteId', 'patch'],
                        },
                        {
                            type: 'object',
                            additionalProperties: false,
                            properties: { type: { type: 'string', enum: ['delete'] }, noteId: { type: 'string' } },
                            required: ['type', 'noteId'],
                        },
                        {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                type: { type: 'string', enum: ['insert'] },
                                note: {
                                    type: 'object',
                                    additionalProperties: false,
                                    properties: NOTE_EDIT_FIELDS,
                                    required: ['pitch', 'startBeat', 'duration'],
                                },
                            },
                            required: ['type', 'note'],
                        },
                    ],
                },
            },
        },
        ['clipId', 'operations'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'quantizeNotes',
        'Snap every note in one MIDI clip to an explicit beat grid.',
        {
            clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
            gridSize: { type: 'number', description: 'Beat grid greater than 0 and at most 64' },
        },
        ['clipId', 'gridSize'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'removeShortMidiOverlaps',
        'Remove only same-pitch/channel MIDI note overlaps strictly below an explicit millisecond threshold in one selected clip.',
        {
            clipId: { type: 'string', description: 'Application-admitted selected MIDI clip ID' },
            maximumOverlapMs: {
                type: 'number',
                exclusiveMinimum: 0,
                maximum: 1_000,
                description: 'Strict millisecond overlap ceiling; equality is preserved',
            },
        },
        ['clipId', 'maximumOverlapMs'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'arpeggiate',
        'Add one application-projected offbeat arpeggio to an exact selected chord clip while preserving its source notes and chord boundaries.',
        {
            clipId: { type: 'string', description: 'Application-admitted selected MIDI chord clip ID' },
            pattern: { type: 'string', enum: ['up'] },
            rate: { type: 'number', enum: [8], description: 'Exact eighth-note rate' },
            octaves: { type: 'number', enum: [1], description: 'Preserve the absolute source voicing' },
            gate: { type: 'number', enum: [50], description: 'Half-step gate percentage' },
        },
        ['clipId', 'pattern', 'rate', 'octaves', 'gate'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'createDrumPreviewBranches',
        'Create exactly three app-owned preview branches for one admitted eight-bar drum section while preserving Kick and varying only Snare and Hi-Hat programming.',
        {
            sectionId: {
                type: 'string',
                description: 'Exact application-admitted eight-bar section ID',
            },
            candidateCount: {
                type: 'number',
                enum: [3],
                description: 'Exactly three candidates',
            },
            varyingRoles: {
                type: 'array',
                items: { type: 'string', enum: ['snare', 'hi-hat'] },
                minItems: 2,
                maxItems: 2,
                uniqueItems: true,
                description: 'Exact mutable drum roles, ordered Snare then Hi-Hat',
            },
        },
        ['sectionId', 'candidateCount', 'varyingRoles'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'copyMidiArticulations',
        'Copy only per-note articulation between one exact pair of structurally matched MIDI clips.',
        {
            sourceClipId: { type: 'string', description: 'Application-admitted source MIDI clip ID' },
            targetClipId: { type: 'string', description: 'Application-admitted target MIDI clip ID' },
        },
        ['sourceClipId', 'targetClipId'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'extractGroove',
        "Extract the timing and velocity feel of one MIDI clip into a new groove template in the project's groove pool, named after the clip; the clip itself does not change.",
        {
            clipId: { type: 'string', description: 'Existing MIDI clip ID whose notes carry the groove' },
            subdivision: {
                type: 'string',
                enum: ['1/8', '1/16', '1/32', '1/16T'],
                description: 'Grid the groove is measured against; defaults to 1/16',
            },
        },
        ['clipId'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'applyGroove',
        "Assign one groove template from the project's groove pool to one unlocked MIDI clip on an unfrozen track, so its notes play with the template's timing and velocity feel; the stored notes do not change and the clip's previous groove is restored on undo.",
        {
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
        ['clipId', 'grooveId'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'transposeNotes',
        'Transpose every note in one MIDI clip by an explicit semitone delta.',
        {
            clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
            semitones: { type: 'integer', description: 'Non-zero semitone delta from -127 through 127' },
        },
        ['clipId', 'semitones'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'invertNotes',
        'Invert every pitch in one MIDI clip around its current pitch range.',
        { clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' } },
        ['clipId'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'retrogradeNotes',
        'Reverse every note in one MIDI clip across its current time range.',
        { clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' } },
        ['clipId'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'quantizeNoteLengths',
        'Snap every note duration in one MIDI clip to an explicit beat grid.',
        {
            clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
            gridSize: {
                type: 'number',
                minimum: 0.03125,
                maximum: 64,
                description: 'Beat grid from 0.03125 through 64',
            },
        },
        ['clipId', 'gridSize'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'scaleAllVelocities',
        'Scale every note velocity in one MIDI clip by an explicit factor.',
        {
            clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
            factor: {
                type: 'number',
                exclusiveMinimum: 0,
                maximum: 16,
                description: 'Velocity factor greater than 0 and at most 16, excluding 1',
            },
        },
        ['clipId', 'factor'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'setAllVelocities',
        'Set every note velocity in one MIDI clip to an explicit MIDI value.',
        {
            clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
            velocity: { type: 'integer', minimum: 1, maximum: 127, description: 'MIDI velocity from 1 through 127' },
        },
        ['clipId', 'velocity'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'scaleVelocities',
        "Remap the velocity of every note in one MIDI clip through a named curve that reshapes the clip's softest-to-loudest span within minVelocity..maxVelocity: linear, exponential, logarithmic and s-curve span the whole range, compress narrows the span toward the middle of it, and expand widens it toward both ends.",
        {
            clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
            curve: {
                type: 'string',
                enum: ['linear', 'exponential', 'logarithmic', 's-curve', 'compress', 'expand'],
                description: 'Velocity response curve',
            },
            minVelocity: {
                type: 'integer',
                minimum: 1,
                maximum: 127,
                description: 'Lower bound of the output velocity range, from 1 through 127; defaults to 1',
            },
            maxVelocity: {
                type: 'integer',
                minimum: 1,
                maximum: 127,
                description: 'Upper bound of the output velocity range, from 1 through 127; defaults to 127',
            },
        },
        ['clipId', 'curve'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'humanizeNotes',
        'Loosen the timing and velocity of every note in one MIDI clip by a seeded random offset; the application fixes the seed when the command is compiled, so redo lands every note exactly where it first landed.',
        {
            clipId: { type: 'string', description: 'Existing unlocked non-empty MIDI clip ID' },
            amount: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description:
                    'Timing looseness from 0 (none) through 1; each note moves by up to an eighth of this many beats either way (never before the clip start), and its velocity too unless velocityAmount is given',
            },
            velocityAmount: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description:
                    'Velocity looseness from 0 through 1; each note moves by up to five times this many velocity steps either way; defaults to amount',
            },
        },
        ['clipId', 'amount'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'addChordEvent',
        'Add one chord to the project chord track at an explicit beat.',
        {
            beat: { type: 'number', minimum: 0, description: 'Chord start in beats (bar 1 = beat 0)' },
            root: { type: 'integer', minimum: 0, maximum: 11, description: 'Root pitch class, C = 0 through B = 11' },
            quality: {
                type: 'string',
                enum: [
                    'major',
                    'minor',
                    'dim',
                    'aug',
                    'sus2',
                    'sus4',
                    '7',
                    'maj7',
                    'min7',
                    'dim7',
                    'aug7',
                    '6',
                    'min6',
                    '9',
                    'add9',
                    'min9',
                    '7sus4',
                ],
                description: 'Chord quality',
            },
            duration: {
                type: 'number',
                minimum: 0.25,
                description: 'Chord length in beats, at least 0.25; defaults to 4',
            },
        },
        ['beat', 'root', 'quality'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'clearChordTrack',
        'Remove every chord from the project chord track.',
        {},
        [],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'toggleChordTrack',
        'Turn the project chord track on or off without changing its chords.',
        { enabled: { type: 'boolean', description: 'true=enable the chord track, false=disable it' } },
        ['enabled'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'renameTrack',
        'Rename a track.',
        { trackId: { type: 'string' }, name: { type: 'string' } },
        ['trackId', 'name'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'muteTrack',
        'Mute or unmute a track.',
        {
            trackId: { type: 'string' },
            muted: { type: 'boolean', description: 'true=mute, false=unmute' },
        },
        ['trackId', 'muted'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'soloTrack',
        'Solo or unsolo a track (only hear this track).',
        {
            trackId: { type: 'string' },
            soloed: { type: 'boolean', description: 'true=solo, false=unsolo' },
        },
        ['trackId', 'soloed'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'selectTake',
        "Select one take as a track's active comp take.",
        {
            trackId: { type: 'string' },
            takeId: { type: 'string', description: "Existing take ID on that track's take lane" },
        },
        ['trackId', 'takeId'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setSoloSafe',
        'Enable or disable solo-safe protection for a track.',
        {
            trackId: { type: 'string' },
            soloSafe: { type: 'boolean', description: 'true=enable solo safe, false=disable solo safe' },
        },
        ['trackId', 'soloSafe'],
        'bounded-reversible',
        false
    ),
    expectedCommand('clearSolos', 'Unsolo every currently soloed track.', {}, [], 'broad-reversible', true),
    expectedCommand(
        'armTrack',
        'Arm or disarm a track for recording.',
        {
            trackId: { type: 'string' },
            armed: { type: 'boolean', description: 'true=arm, false=disarm' },
        },
        ['trackId', 'armed'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'duplicateTrack',
        'Duplicate a track with all clips and devices.',
        { trackId: { type: 'string' } },
        ['trackId'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'setTrackGain',
        `Set track volume in decibels. Exactly one of gainDb, deltaDb, or gain. ${describeLevelLawDb(TRACK_FADER_LAW)}.`,
        {
            trackId: { type: 'string' },
            gainDb: { type: 'number', description: `Absolute level. ${describeLevelLawDb(TRACK_FADER_LAW)}` },
            deltaDb: {
                type: 'number',
                description: `Change relative to the track's current level, in decibels (negative is quieter). The result must land within ${describeLevelLawDb(TRACK_FADER_LAW)}`,
            },
            gain: {
                type: 'number',
                description: `Deprecated linear amplitude; prefer gainDb (absolute dB) or deltaDb (relative dB). ${FADER_GAIN_RANGE_DESCRIPTION}, ${FADER_MAX_GAIN_LABEL}=max`,
            },
        },
        ['trackId'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setTrackPan',
        'Pan a track left/right. -50=hard left, 0=center, 50=hard right.',
        { trackId: { type: 'string' }, pan: { type: 'number', description: '-50 to 50' } },
        ['trackId', 'pan'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setTrackColor',
        'Color-code a track for visual organization.',
        {
            trackId: { type: 'string' },
            color: { type: 'string', description: 'Six-digit hexadecimal color (for example #ff5500)' },
        },
        ['trackId', 'color'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'reorderTrack',
        'Move a track to a new position in the track list.',
        { trackId: { type: 'string' }, newIndex: { type: 'number', description: '0-based index in the track list' } },
        ['trackId', 'newIndex'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setTempo',
        'Set the tempo in BPM. Range: 20–300. With a tempo map, edits the tempo event governing the playhead.',
        { bpm: { type: 'number' } },
        ['bpm'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'setTimeSignature',
        'Set the project time signature.',
        {
            numerator: { type: 'integer', description: 'Whole-number beat count from 1 through 32' },
            denominator: { type: 'integer', enum: [2, 4, 8, 16], description: 'Beat unit' },
        },
        ['numerator', 'denominator'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'setPlayback',
        'Set transport playback to playing or paused.',
        { playing: { type: 'boolean', description: 'true=start or resume playback, false=pause playback' } },
        ['playing'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'stopPlayback',
        'Stop playback and return the playhead to the start.',
        {},
        [],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'seekPlayhead',
        'Move the playhead to a specific nonnegative beat position.',
        { beat: { type: 'number', minimum: 0, description: 'Beat position (bar 1 = beat 0)' } },
        ['beat'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'addMarker',
        'Add a named arrangement marker at a specific nonnegative beat.',
        {
            beat: { type: 'number', minimum: 0, description: 'Marker beat position (bar 1 = beat 0)' },
            name: { type: 'string', description: 'Explicit marker label' },
        },
        ['beat', 'name'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'removeMarker',
        'Delete one existing arrangement marker identified by its exact beat and label.',
        {
            beat: { type: 'number', minimum: 0, description: 'Exact beat of the existing marker' },
            name: { type: 'string', description: 'Exact visible marker label' },
        },
        ['beat', 'name'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'setMarkerColor',
        'Set one existing arrangement marker to a named palette color.',
        {
            beat: { type: 'number', minimum: 0, description: 'Exact beat of the existing marker' },
            name: { type: 'string', description: 'Exact visible marker label' },
            color: {
                type: 'string',
                enum: ['teal', 'sage', 'amber', 'rose', 'indigo', 'coral', 'blue', 'terracotta', 'plum'],
                description: 'Named marker palette color',
            },
        },
        ['beat', 'name', 'color'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'addSection',
        'Add a named arrangement section spanning one explicit beat range.',
        {
            startBeat: { type: 'number', minimum: 0, description: 'Section start beat' },
            endBeat: { type: 'number', minimum: 0, description: 'Section end beat, strictly after startBeat' },
            name: { type: 'string', description: 'Explicit section label' },
        },
        ['startBeat', 'endBeat', 'name'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'removeSection',
        'Delete one existing arrangement section identified by its exact range and label.',
        {
            startBeat: { type: 'number', minimum: 0, description: 'Exact section start beat' },
            endBeat: { type: 'number', minimum: 0, description: 'Exact section end beat' },
            name: { type: 'string', description: 'Exact visible section label' },
        },
        ['startBeat', 'endBeat', 'name'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'renameSection',
        'Rename one existing arrangement section identified by its exact range and current label.',
        {
            startBeat: { type: 'number', minimum: 0, description: 'Exact section start beat' },
            endBeat: { type: 'number', minimum: 0, description: 'Exact section end beat' },
            name: { type: 'string', description: 'Exact current section label' },
            newName: { type: 'string', description: 'Explicit replacement section label' },
        },
        ['startBeat', 'endBeat', 'name', 'newName'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setLoopEnabled',
        "Enable or disable the project loop; enabling with no valid loop region sets the region to the arrangement's clips, or one bar.",
        { enabled: { type: 'boolean', description: 'true=enable looping, false=disable looping' } },
        ['enabled'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setLoopRegion',
        'Set project loop bounds without changing whether looping is enabled.',
        {
            startBeat: { type: 'number', description: 'Non-negative loop start beat' },
            endBeat: { type: 'number', description: 'Loop end beat, strictly after startBeat' },
        },
        ['startBeat', 'endBeat'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setPunchIn',
        'Set the punch-in endpoint at one explicit beat without changing whether punch recording is enabled.',
        {
            beat: {
                type: 'number',
                minimum: 0,
                exclusiveMaximum: Number.MAX_VALUE,
                description: 'Punch-in beat; may move punch-out later to preserve a valid region',
            },
        },
        ['beat'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'setPunchOut',
        'Set the punch-out endpoint at one explicit beat without changing whether punch recording is enabled.',
        {
            beat: {
                type: 'number',
                exclusiveMinimum: 0,
                maximum: Number.MAX_VALUE,
                description: 'Punch-out beat; may move punch-in earlier to preserve a valid region',
            },
        },
        ['beat'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'setPunchEnabled',
        'Enable or disable Transport Punch In/Out until changed without changing the punch region or background capture.',
        {
            enabled: {
                type: 'boolean',
                description: 'true=enable Transport Punch In/Out, false=disable; punch endpoints remain unchanged',
            },
        },
        ['enabled'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'setMetronomeEnabled',
        'Enable or disable the metronome.',
        { enabled: { type: 'boolean', description: 'true=enable, false=disable' } },
        ['enabled'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setMetronomeVolume',
        `Set metronome volume in decibels. Exactly one of volumeDb, deltaDb, or volume. ${describeLevelLawDb(METRONOME_LEVEL_LAW)}.`,
        {
            volumeDb: {
                type: 'number',
                description: `Absolute metronome level. ${describeLevelLawDb(METRONOME_LEVEL_LAW)}`,
            },
            deltaDb: { type: 'number', description: 'Relative change in decibels from the current metronome level.' },
            volume: { type: 'number', description: 'Deprecated linear volume from 0.0 to 1.0; prefer decibels.' },
        },
        [],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'toggleCountIn',
        'Turn the count-in on or off. Always states the wanted state; it never flips the current one.',
        { enabled: { type: 'boolean', description: 'true=turn on, false=turn off' } },
        ['enabled'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setCountInBars',
        'Set the count-in length in whole bars, from 1 to 8.',
        { bars: { type: 'integer', minimum: 1, maximum: 8, description: 'Whole bars, 1 to 8' } },
        ['bars'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'togglePreRoll',
        'Turn the pre-roll on or off. Always states the wanted state; it never flips the current one.',
        { enabled: { type: 'boolean', description: 'true=turn on, false=turn off' } },
        ['enabled'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setPreRollBars',
        'Set the pre-roll length in whole bars, from 1 to 8.',
        { bars: { type: 'integer', minimum: 1, maximum: 8, description: 'Whole bars, 1 to 8' } },
        ['bars'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setMasterGain',
        `Set the master output volume in decibels. Exactly one of gainDb, deltaDb, or gain. ${describeLevelLawDb(TRACK_FADER_LAW)}.`,
        {
            gainDb: { type: 'number', description: `Absolute level. ${describeLevelLawDb(TRACK_FADER_LAW)}` },
            deltaDb: {
                type: 'number',
                description: `Change relative to the master's current level, in decibels (negative is quieter). The result must land within ${describeLevelLawDb(TRACK_FADER_LAW)}`,
            },
            gain: {
                type: 'number',
                description: `Deprecated linear amplitude; prefer gainDb (absolute dB) or deltaDb (relative dB). ${FADER_GAIN_RANGE_DESCRIPTION}`,
            },
        },
        [],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'setVcaGain',
        `Set an existing VCA group gain in decibels. Exactly one of gainDb, deltaDb, or gain. ${describeLevelLawDb(VCA_LEVEL_LAW)}.`,
        {
            vcaGroupId: { type: 'string', description: 'Existing VCA group ID' },
            gainDb: { type: 'number', description: `Absolute VCA gain. ${describeLevelLawDb(VCA_LEVEL_LAW)}` },
            deltaDb: { type: 'number', description: 'Relative change in decibels from the current VCA gain.' },
            gain: { type: 'number', description: 'Deprecated linear gain from 0.0 to 2.0; prefer decibels.' },
        },
        ['vcaGroupId'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'createVcaGroup',
        'Create a named VCA group from one or more existing tracks.',
        {
            name: { type: 'string', description: 'Explicit new VCA group name' },
            trackIds: {
                type: 'array',
                items: { type: 'string' },
                minItems: 1,
                uniqueItems: true,
                description: 'Existing non-master track IDs to place in the VCA group',
            },
        },
        ['name', 'trackIds'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'assignToVca',
        'Assign one existing non-master track to an existing VCA group.',
        {
            trackId: { type: 'string', description: 'Existing non-master track ID' },
            vcaGroupId: { type: 'string', description: 'Existing VCA group ID' },
        },
        ['trackId', 'vcaGroupId'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'removeFromVca',
        'Remove one existing non-master track from its current VCA group.',
        { trackId: { type: 'string', description: 'Existing assigned non-master track ID' } },
        ['trackId'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'addDevice',
        'Insert a platform-available built-in device into a track device chain.',
        {
            trackId: { type: 'string', description: 'Existing track ID that accepts devices' },
            deviceType: { type: 'string', description: 'Available built-in device ID or unique display name' },
            afterDeviceId: { type: 'string', description: 'Existing device ID after which to insert' },
        },
        ['trackId', 'deviceType'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'removeDevice',
        'Remove an existing device from its track device chain.',
        { deviceId: { type: 'string', description: 'Existing device ID' } },
        ['deviceId'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'setDeviceParameter',
        'Adjust one existing device parameter using its exact context device ID, parameter ID, native unit, and range (for example eq-mid-freq, comp-ratio, rev-mix, or comp-threshold).',
        {
            deviceId: { type: 'string' },
            paramId: {
                type: 'string',
                description:
                    'Exact parameter ID from context (for example eq-mid-freq, comp-ratio, rev-mix, or comp-threshold)',
            },
            value: {
                type: 'number',
                description: 'Value in the exact native unit and range declared for that context parameter',
            },
        },
        ['deviceId', 'paramId', 'value'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'bypassDevice',
        'Bypass or re-enable an effect (keeps settings, just disables processing).',
        { deviceId: { type: 'string' }, bypassed: { type: 'boolean' } },
        ['deviceId', 'bypassed'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'addSend',
        `Route a copy of a track's signal to a bus (parallel processing). Exactly one of levelDb, deltaDb, or level. ${describeLevelLawDb(SEND_LEVEL_LAW)}.`,
        {
            trackId: { type: 'string' },
            busId: { type: 'string' },
            levelDb: { type: 'number', description: `Absolute send level. ${describeLevelLawDb(SEND_LEVEL_LAW)}` },
            deltaDb: {
                type: 'number',
                description: `Change measured from unity, in decibels (negative is quieter): a new send starts at 0 dB, the full copy of the tapped signal. The result must land within ${describeLevelLawDb(SEND_LEVEL_LAW)}`,
            },
            level: {
                type: 'number',
                description:
                    'Deprecated linear amplitude; prefer levelDb (absolute dB) or deltaDb (relative dB). Send level 0.0–1.0',
            },
            preFader: { type: 'boolean', description: 'False for a post-fader send; true for pre-fader' },
        },
        ['trackId', 'busId'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'setSend',
        `Adjust the send level from a track to a bus. Exactly one of levelDb, deltaDb, or level. ${describeLevelLawDb(SEND_LEVEL_LAW)}.`,
        {
            trackId: { type: 'string' },
            busId: { type: 'string' },
            levelDb: { type: 'number', description: `Absolute send level. ${describeLevelLawDb(SEND_LEVEL_LAW)}` },
            deltaDb: {
                type: 'number',
                description: `Change relative to the send's current level, in decibels (negative is quieter). The result must land within ${describeLevelLawDb(SEND_LEVEL_LAW)}`,
            },
            level: {
                type: 'number',
                description:
                    'Deprecated linear amplitude; prefer levelDb (absolute dB) or deltaDb (relative dB). Send level 0.0–1.0',
            },
        },
        ['trackId', 'busId'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'removeSend',
        'Remove a send from a track to a bus.',
        { trackId: { type: 'string' }, busId: { type: 'string' } },
        ['trackId', 'busId'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'setTrackOutput',
        "Route a track's output to a specific bus or master.",
        {
            trackId: { type: 'string' },
            outputId: { type: 'string', description: 'Destination track/bus ID' },
        },
        ['trackId', 'outputId'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'addSidechainRoute',
        'Route one source track into a supported sidechain compressor on a distinct target track; use targetDeviceId when an app-owned capability enumerates an exact device.',
        {
            sourceTrackId: { type: 'string', description: 'Existing routable trigger track ID' },
            targetTrackId: { type: 'string', description: 'Distinct routable destination track ID' },
            targetDeviceId: { type: 'string', description: 'Exact app-scoped sidechain-capable device ID' },
        },
        ['sourceTrackId', 'targetTrackId'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'removeSidechainRoute',
        'Remove the single existing sidechain route between two distinct tracks.',
        {
            sourceTrackId: { type: 'string', description: 'Existing routable trigger track ID' },
            targetTrackId: { type: 'string', description: 'Distinct routable destination track ID' },
        },
        ['sourceTrackId', 'targetTrackId'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'addAdjustmentRegion',
        'Add one app-grounded section region to an existing adjustment layer without changing its processing settings.',
        {
            layerId: { type: 'string', description: 'Exact app-grounded adjustment-layer ID' },
            startBeat: { type: 'number', minimum: 0 },
            endBeat: { type: 'number', exclusiveMinimum: 0 },
            blend: { type: 'number', minimum: 0, maximum: 1 },
            fadeInBeats: { type: 'number', minimum: 0 },
            fadeOutBeats: { type: 'number', minimum: 0 },
        },
        ['layerId', 'startBeat', 'endBeat', 'blend', 'fadeInBeats', 'fadeOutBeats'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'automateParameterRange',
        "Hold one parameter of an existing track — its gain, its pan, the level of one of its sends, or an automatable parameter of a device on it — at a target across a section, a run of bars, or a span of beats, in either direction. The lane ramps in from the value it already draws at the range start and back out to the value it draws at the range end; outside the range it is unchanged, and the lane is created when the track has none. State the range once and the target exactly once: valueDb or deltaDb for gain and send levels, value in the lane's own units otherwise.",
        {
            trackId: { type: 'string', description: 'Existing track ID' },
            parameterId: {
                type: 'string',
                description:
                    'Parameter to automate: "gain" or "pan" for the track itself, "send:<busId>" for the level of this track\'s existing send to that bus, or "<deviceId>:<parameterId>" for an automatable parameter of a device already on this track',
            },
            range: {
                type: 'object',
                additionalProperties: false,
                description:
                    'Exactly one form: section (barsBefore: bars ending where it starts); startBar with endBar; or startBeat with endBeat. Bars count from 1 through the project meter.',
                properties: {
                    section: {
                        type: 'string',
                        description:
                            'Existing section name, optionally with an ordinal among sections of that name: "Chorus", "Chorus 2", "the second chorus", "the last verse"',
                    },
                    barsBefore: { type: 'integer', minimum: 1 },
                    startBar: { type: 'integer', minimum: 1, description: 'First bar of the range' },
                    endBar: { type: 'integer', minimum: 1, description: 'Last bar of the range, inclusive' },
                    startBeat: { type: 'number', minimum: 0, description: 'Range start, in beats' },
                    endBeat: { type: 'number', exclusiveMinimum: 0, description: 'Range end, in beats, exclusive' },
                },
            },
            valueDb: {
                type: 'number',
                description:
                    'Absolute level the range holds, gain and send targets only. Gain: -60 dB (floor) to 6 dB (ceiling); 0 dB is unity. Send: -60 dB (floor) to 0 dB (ceiling); 0 dB is unity',
            },
            deltaDb: {
                type: 'number',
                description:
                    'Change from the level the lane draws at the range start, in decibels (negative is quieter); gain and send targets only, and the result must stay within the same window as valueDb',
            },
            value: {
                type: 'number',
                description:
                    "Target in the lane's own units: pan runs from -1 (hard left) through 0 (center) to 1 (hard right); a device parameter uses its own unit and range",
            },
            rampIn: {
                type: 'number',
                minimum: 0,
                description:
                    'Length in beats of the ramp from the range start into the target; a short ramp such as half a beat keeps a level change from clicking. Omit for an instant change',
            },
            rampOut: {
                type: 'number',
                minimum: 0,
                description:
                    'Length in beats of the ramp from the target back to the range end; a short ramp keeps the change from clicking. Omit for an instant change. rampIn and rampOut together must fit in the range',
            },
        },
        ['trackId', 'parameterId', 'range'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'renderProjectSections',
        'Render exact arrangement sections to owner-local audio objects after project commit.',
        {
            sectionIds: {
                type: 'array',
                items: { type: 'string' },
                minItems: 1,
                uniqueItems: true,
                description: 'Every exact app-grounded arrangement section ID to render',
            },
        },
        ['sectionIds'],
        'external-effect',
        true
    ),
    expectedCommand(
        'addAutomationLane',
        'Create an automation lane on an existing track for its gain, its pan, or an automatable parameter of a device in its chain.',
        {
            trackId: { type: 'string', description: 'Existing track ID' },
            parameterId: {
                type: 'string',
                description:
                    'Parameter to automate: "gain" or "pan" for the track itself, or "<deviceId>:<parameterId>" for a parameter of a device already on this track, joining that device\'s ID and the parameter\'s ID with a colon',
            },
            binding: {
                type: 'string',
                pattern: '^[a-z][a-z0-9-]{0,63}$',
                description:
                    'Optional plan-local name. Later calls may target this newly created automation lane as $<binding>.',
            },
        },
        ['trackId', 'parameterId'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'addAutomationPoint',
        'Add a value at an explicit beat on an existing track automation lane. Exactly one of valueDb, deltaDb, or value; the decibel forms are accepted only on a gain lane, whose minValueDb and maxValueDb state its window.',
        {
            laneId: {
                type: 'string',
                description:
                    'Existing track automation lane ID, or $<binding> for a lane an earlier call in this plan creates',
            },
            beat: { type: 'number', description: 'Non-negative project beat' },
            valueDb: {
                type: 'number',
                description: `Absolute level, gain lanes only. Within the lane's own minValueDb and maxValueDb; ${describeLevelLawDb(TRACK_FADER_LAW)}`,
            },
            deltaDb: {
                type: 'number',
                description:
                    "Change relative to the level the gain lane already draws at this beat, in decibels (negative is quieter). Gain lanes only; the result must land within the lane's own minValueDb and maxValueDb",
            },
            value: {
                type: 'number',
                description: 'Value within the selected lane minValue and maxValue bounds',
            },
            curve: {
                type: 'string',
                enum: ['linear', 'step', 'exponential', 's-curve', 'stairs', 'smooth', 'bezier'],
                description: 'Interpolation from this point to the next',
            },
        },
        ['laneId', 'beat'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setAutomationLaneEnabled',
        'Enable or disable an existing track automation lane.',
        {
            laneId: { type: 'string', description: 'Existing track automation lane ID' },
            enabled: { type: 'boolean', description: 'true=enable, false=disable' },
        },
        ['laneId', 'enabled'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setAutomationMode',
        "Set an existing track's automation mode.",
        {
            trackId: { type: 'string', description: 'Existing track ID' },
            mode: { type: 'string', enum: ['read', 'write', 'touch', 'latch', 'off'] },
        },
        ['trackId', 'mode'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'scaleAutomation',
        'Scale values on one existing track automation lane.',
        {
            laneId: { type: 'string', description: 'Existing track automation lane ID' },
            factor: { type: 'number', description: 'Greater than 0 and at most 16' },
        },
        ['laneId', 'factor'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'stretchAutomation',
        'Stretch timing on one existing track automation lane.',
        {
            laneId: { type: 'string', description: 'Existing track automation lane ID' },
            factor: { type: 'number', description: 'Greater than 0 and at most 16' },
        },
        ['laneId', 'factor'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'invertAutomation',
        'Invert values across one existing track automation lane range.',
        { laneId: { type: 'string', description: 'Existing track automation lane ID' } },
        ['laneId'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'reverseAutomation',
        'Reverse the timing of one existing track automation lane.',
        { laneId: { type: 'string', description: 'Existing track automation lane ID' } },
        ['laneId'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'thinAutomation',
        'Reduce redundant points on one existing track automation lane.',
        {
            laneId: { type: 'string', description: 'Existing track automation lane ID' },
            tolerance: { type: 'number', description: 'Optional positive tolerance within the lane value span' },
        },
        ['laneId'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'quantizeAutomation',
        'Snap point timing on one existing track automation lane to a beat grid.',
        {
            laneId: { type: 'string', description: 'Existing track automation lane ID' },
            gridSize: { type: 'number', description: 'Beat grid greater than 0 and at most 64' },
        },
        ['laneId', 'gridSize'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'setYeastProcessorParam',
        'Set one parameter of one Yeast MIDI effect processor.',
        {
            processorId: { type: 'string', description: 'Existing Yeast processor ID' },
            paramId: { type: 'string', description: 'Parameter name on that processor' },
            value: { type: 'number', description: 'New parameter value' },
        },
        ['processorId', 'paramId', 'value'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setYeastArpPattern',
        "Replace one Yeast arpeggiator's custom step pattern.",
        {
            processorId: { type: 'string', description: 'Existing Yeast arpeggiator processor ID' },
            steps: {
                type: 'array',
                minItems: 1,
                description: 'Full step list, one object per step',
                items: {
                    type: 'object',
                    properties: {
                        active: { type: 'boolean' },
                        stepType: { type: 'string', enum: ['note', 'rest', 'tie', 'chord', 'random'] },
                        noteSelector: {
                            type: 'object',
                            properties: {
                                type: {
                                    type: 'string',
                                    enum: ['next', 'previous', 'index', 'random', 'lowest', 'highest'],
                                },
                                index: { type: 'number' },
                            },
                            required: ['type'],
                        },
                        velocity: { type: 'number' },
                        velocityOverride: { type: 'boolean' },
                        gateMul: { type: 'number' },
                        octaveOffset: { type: 'number' },
                        semitoneOffset: { type: 'number' },
                        probability: { type: 'number' },
                        ratchet: { type: 'number' },
                    },
                    required: [
                        'active',
                        'stepType',
                        'noteSelector',
                        'velocity',
                        'velocityOverride',
                        'gateMul',
                        'octaveOffset',
                        'semitoneOffset',
                        'probability',
                        'ratchet',
                    ],
                },
            },
        },
        ['processorId', 'steps'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setYeastProcessorBypass',
        'Bypass or re-enable one Yeast MIDI effect processor.',
        {
            processorId: { type: 'string', description: 'Existing Yeast processor ID' },
            bypassed: { type: 'boolean', description: 'true=bypass, false=enable' },
        },
        ['processorId', 'bypassed'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'addYeastProcessor',
        'Add one Yeast MIDI effect processor to the rack.',
        {
            processorId: { type: 'string', description: 'New processor ID' },
            type: {
                type: 'string',
                enum: [
                    'arpeggiator',
                    'chord',
                    'chordMemory',
                    'scale',
                    'harmonizer',
                    'repeater',
                    'velocity',
                    'humanizer',
                    'filter',
                    'transposer',
                    'groove',
                    'ccGenerator',
                    'euclidean',
                    'markov',
                    'mutation',
                ],
                description: 'Processor kind from the Yeast catalog',
            },
            name: { type: 'string', description: 'Display name for the new processor' },
        },
        ['processorId', 'type', 'name'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'removeYeastProcessor',
        'Remove one Yeast MIDI effect processor from the rack.',
        {
            processorId: { type: 'string', description: 'Existing Yeast processor ID' },
        },
        ['processorId'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'reorderYeastProcessor',
        'Move one Yeast MIDI effect processor to a new chain position.',
        {
            processorId: { type: 'string', description: 'Existing Yeast processor ID' },
            toIndex: { type: 'integer', description: 'Zero-based chain position to move it to' },
        },
        ['processorId', 'toIndex'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'hideTrack',
        "Hide a track's row from the arrangement and mixer, or show it again; a hidden track still plays.",
        {
            trackId: { type: 'string', description: 'Existing track ID' },
            hidden: { type: 'boolean', description: 'true=hide, false=show' },
        },
        ['trackId', 'hidden'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'foldTrack',
        "Fold a folder track to hide its children's rows, or unfold it.",
        {
            trackId: { type: 'string', description: 'Existing folder track ID' },
            folded: { type: 'boolean', description: 'true=fold, false=unfold' },
        },
        ['trackId', 'folded'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setTrackHeight',
        "Set a track's row height in pixels, from 30 to 300.",
        {
            trackId: { type: 'string', description: 'Existing track ID' },
            height: { type: 'number', minimum: 30, maximum: 300, description: 'Row height in pixels, 30 to 300' },
        },
        ['trackId', 'height'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'disableTrack',
        'Disable a track so it is silent, or enable it again; a disabled track keeps its clips and devices.',
        {
            trackId: { type: 'string', description: 'Existing track ID' },
            disabled: { type: 'boolean', description: 'true=disable, false=enable' },
        },
        ['trackId', 'disabled'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'setTrackNotes',
        "Replace a track's notes text, up to 2000 characters.",
        {
            trackId: { type: 'string', description: 'Existing track ID' },
            notes: { type: 'string', maxLength: 2000, description: 'The new notes text, at most 2000 characters' },
        },
        ['trackId', 'notes'],
        'bounded-reversible',
        false
    ),
    expectedCommand(
        'deleteTime',
        'Delete a range of time from the whole project: every track, marker, automation lane and tempo or meter change inside the range is removed and everything after it moves earlier by the range length. Clips on a locked clip or a frozen track refuse the edit.',
        { range: TIME_RANGE_PROPERTY },
        ['range'],
        'destructive-reversible',
        true
    ),
    expectedCommand(
        'insertTime',
        'Insert empty bars into the whole project at a bar: everything from that bar on moves later by the inserted length, and tempo and meter in force there carry across the gap.',
        {
            range: {
                ...TIME_RANGE_PROPERTY,
                description:
                    'The one bar the gap opens at, as startBar equal to endBar, or a section whose start it opens at. Bars count from 1 through the project meter.',
            },
            durationBars: {
                type: 'integer',
                minimum: 1,
                maximum: 256,
                description: 'Whole bars to insert, counted in the meter in force at the insertion point',
            },
        },
        ['range', 'durationBars'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'duplicateTimeRange',
        'Duplicate a range of time across the whole project: the range is copied right after itself and everything after it moves later by the range length.',
        { range: TIME_RANGE_PROPERTY },
        ['range'],
        'broad-reversible',
        true
    ),
    expectedCommand(
        'addTimeSignatureChange',
        'Change the meter from one bar on, leaving the bars before it alone. The bar must open a bar line; a meter already in force there is refused.',
        {
            range: {
                ...TIME_RANGE_PROPERTY,
                description:
                    'The one bar the new meter starts at, as startBar equal to endBar, or a section whose start it starts at. Bars count from 1 through the project meter.',
            },
            numerator: { type: 'integer', minimum: 1, maximum: 32, description: 'Beats per bar' },
            denominator: { type: 'integer', enum: [2, 4, 8, 16], description: 'Beat unit' },
        },
        ['range', 'numerator', 'denominator'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'removeTimeSignatureChange',
        'Remove the meter change that starts at a bar, so the previous meter runs on. The project time signature at the start is not a change and cannot be removed.',
        {
            range: {
                ...TIME_RANGE_PROPERTY,
                description:
                    'The one bar the meter change starts at, as startBar equal to endBar. Bars count from 1 through the project meter.',
            },
        },
        ['range'],
        'authority-sensitive',
        true
    ),
    expectedCommand(
        'unfreezeTrack',
        'Unfreeze a frozen track so it plays its own clips and devices again instead of its rendered take.',
        {
            trackId: { type: 'string', description: 'Existing frozen track ID' },
        },
        ['trackId'],
        'broad-reversible',
        true
    ),
];

const EXPECTED_GROUNDING = [
    {
        actionType: 'importStemSet',
        intentPhrases: ['import stems and create a starting mix'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'addTrack',
        intentPhrases: [
            'add track',
            'create track',
            'add new track',
            'create new track',
            'add audio track',
            'create audio track',
            'add an audio track',
            'create an audio track',
            'add midi track',
            'create midi track',
            'add a midi track',
            'create a midi track',
            'add folder track',
            'create folder track',
            'add a folder track',
            'create a folder track',
        ],
        targetRules: [],
        valueRules: [
            { argument: 'name', kind: 'text-after-keyword-if-present', keywords: ['named', 'called'] },
            { argument: 'kind', kind: 'enum-if-present', values: ['audio', 'midi', 'folder'] },
        ],
    },
    {
        actionType: 'createBus',
        intentPhrases: [
            'add bus',
            'create bus',
            'add a bus',
            'create a bus',
            'add bus track',
            'create bus track',
            'add a bus track',
            'create a bus track',
            'add a new bus',
            'create a new bus',
            'make a bus',
            'make a new bus',
            'set up a bus',
            'set up a new bus',
        ],
        targetRules: [],
        valueRules: [{ argument: 'name', kind: 'text-after-keyword-if-present', keywords: ['named', 'called'] }],
    },
    {
        actionType: 'removeTrack',
        intentPhrases: ['delete track', 'remove track', 'delete', 'remove'],
        targetRules: [{ argument: 'trackId', capability: 'removable-track' }],
        valueRules: [],
    },
    {
        actionType: 'addClip',
        intentPhrases: ['add midi clip', 'add a midi clip', 'create midi clip', 'create a midi clip'],
        targetRules: [{ argument: 'trackId', capability: 'track', promptRole: 'container' }],
        valueRules: [
            { argument: 'startBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'from' },
            { argument: 'endBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'to' },
            {
                argument: 'name',
                kind: 'text-after-keyword-if-present',
                keywords: ['named', 'called'],
                requiredInPrompt: true,
                terminators: ['on', 'to', 'into', 'from'],
            },
        ],
    },
    {
        actionType: 'duplicateClip',
        intentPhrases: ['duplicate clip', 'copy clip'],
        targetRules: [{ argument: 'clipId', capability: 'clip' }],
        valueRules: [],
    },
    {
        actionType: 'duplicateClipToNextBar',
        intentPhrases: ['duplicate clip to next bar', 'copy clip to next bar', 'duplicate to next bar'],
        targetRules: [{ argument: 'clipId', capability: 'clip' }],
        valueRules: [],
    },
    {
        actionType: 'removeClip',
        intentPhrases: ['delete clip', 'remove clip', 'delete', 'remove'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [],
    },
    {
        actionType: 'moveClip',
        intentPhrases: [
            'move clip',
            'move the clip',
            'move selected clip',
            'move the selected clip',
            'move current clip',
            'move the current clip',
            'move this clip',
        ],
        targetRules: [
            { argument: 'clipId', capability: 'editable-clip', promptRole: 'source' },
            { argument: 'trackId', capability: 'track', allowBatchLocal: false, promptRole: 'destination' },
        ],
        valueRules: [
            {
                argument: 'startBeat',
                kind: 'number-if-present',
                requiredInPrompt: true,
                connector: 'beat',
                match: 'exact',
            },
        ],
    },
    {
        actionType: 'splitClip',
        intentPhrases: [
            'split clip',
            'split the clip',
            'split selected clip',
            'split the selected clip',
            'split current clip',
            'split the current clip',
            'split this clip',
            'cut clip',
            'cut the clip',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [
            {
                argument: 'beat',
                kind: 'number-if-present',
                requiredInPrompt: true,
                connector: 'beat',
                match: 'exact',
            },
        ],
    },
    {
        actionType: 'renameClip',
        intentPhrases: ['rename clip'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip', promptRole: 'source' }],
        valueRules: [{ argument: 'name', kind: 'text-after-connector', connector: 'to' }],
    },
    {
        actionType: 'trimClipStart',
        intentPhrases: ['trim clip start', 'trim start'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [{ argument: 'newStartBeat', kind: 'number-if-present', requiredInPrompt: true }],
    },
    {
        actionType: 'trimClipEnd',
        intentPhrases: ['trim clip end', 'trim end'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [{ argument: 'newEndBeat', kind: 'number-if-present', requiredInPrompt: true }],
    },
    {
        actionType: 'nudgeClip',
        intentPhrases: ['nudge clip', 'nudge'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [{ argument: 'beats', kind: 'number-if-present', requiredInPrompt: true }],
    },
    {
        actionType: 'slipClipContent',
        intentPhrases: ['slip clip', 'slip clip content'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [{ argument: 'offset', kind: 'number-if-present', requiredInPrompt: true }],
    },
    {
        actionType: 'drawClip',
        intentPhrases: ['draw clip', 'draw a clip', 'create clip', 'create a clip'],
        targetRules: [{ argument: 'trackId', capability: 'track', promptRole: 'container' }],
        valueRules: [
            { argument: 'startBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'from' },
            { argument: 'endBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'to' },
            {
                argument: 'name',
                kind: 'text-after-keyword-if-present',
                keywords: ['named', 'called'],
                requiredInPrompt: true,
                terminators: ['on', 'to', 'into', 'from'],
            },
        ],
    },
    {
        actionType: 'duplicateClipAt',
        intentPhrases: ['duplicate clip to', 'copy clip to'],
        targetRules: [
            { argument: 'clipId', capability: 'editable-clip', promptRole: 'source' },
            { argument: 'destinationTrackId', capability: 'track', allowBatchLocal: false, promptRole: 'destination' },
        ],
        valueRules: [{ argument: 'startBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'to' }],
    },
    {
        actionType: 'createPatternInstance',
        intentPhrases: ['pattern instance', 'instance of the pattern', 'linked copy', 'linked instance'],
        targetRules: [
            { argument: 'sourceClipId', capability: 'clip', allowBatchLocal: false },
            { argument: 'targetTrackId', capability: 'track', allowBatchLocal: false },
        ],
        valueRules: [
            {
                argument: 'startBeat',
                kind: 'number-if-present',
                requiredInPrompt: true,
                connector: 'beat',
                match: 'exact',
            },
        ],
    },
    {
        actionType: 'detachPatternInstance',
        intentPhrases: ['detach pattern instance', 'detach instance', 'unlink instance', 'make independent'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip', allowBatchLocal: false }],
        valueRules: [],
    },
    {
        actionType: 'reverseClip',
        intentPhrases: ['reverse clip', 'reverse the clip', 'reverse'],
        targetRules: [{ argument: 'clipId', capability: 'editable-audio-clip' }],
        valueRules: [],
    },
    {
        actionType: 'moveClips',
        intentPhrases: ['move clips', 'move the clips', 'move selected clips'],
        targetRules: [{ argument: 'moves', capability: 'editable-clip', cardinality: 'many' }],
        valueRules: [],
    },
    {
        actionType: 'setClipGain',
        intentPhrases: ['set clip gain', 'clip gain', 'set clip volume'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [
            { argument: 'gainDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            {
                argument: 'gain',
                kind: 'number-if-present',
                requiredInPrompt: true,
                scale: 'percentage-only',
                levelForm: 'linear',
            },
        ],
    },
    {
        actionType: 'muteClip',
        intentPhrases: ['mute clip', 'mute the clip', 'unmute clip', 'unmute the clip'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [
            {
                argument: 'muted',
                kind: 'boolean-intent',
                truePhrases: ['mute clip', 'mute the clip'],
                falsePhrases: ['unmute clip', 'unmute the clip'],
            },
        ],
    },
    {
        actionType: 'setClipColor',
        intentPhrases: ['set clip color', 'set clip colour', 'color clip', 'colour clip'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [{ argument: 'color', kind: 'string-literal' }],
    },
    {
        actionType: 'setClipFade',
        intentPhrases: ['set clip fade', 'set clip fades'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [
            {
                argument: 'fadeInBeats',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                connector: 'from',
                keywords: ['fade in', 'fade-in'],
            },
            {
                argument: 'fadeOutBeats',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                connector: 'to',
                keywords: ['fade out', 'fade-out'],
            },
        ],
    },
    {
        actionType: 'glueClips',
        intentPhrases: [
            'glue clips',
            'glue the clips',
            'glue midi clips',
            'glue',
            'join clips',
            'join the clips',
            'join',
        ],
        targetRules: [
            {
                argument: 'clipIds',
                capability: 'editable-clip',
                cardinality: 'many',
            },
        ],
        valueRules: [],
    },
    {
        actionType: 'quantizeTransients',
        intentPhrases: [
            'quantize transients',
            'quantize the transients',
            'quantize audio',
            'quantize the audio',
            'quantize audio clip',
            'quantize the audio clip',
            'beat detective',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-audio-clip' }],
        valueRules: [{ argument: 'gridSize', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
    },
    {
        actionType: 'stripSilence',
        intentPhrases: [
            'strip silence',
            'strip the silence',
            'strip silence from',
            'remove silence',
            'remove the silence',
            'cut out the silence',
            'cut the silence',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-audio-clip' }],
        valueRules: [],
    },
    {
        actionType: 'crossfadeClips',
        intentPhrases: ['crossfade clips', 'crossfade clip', 'crossfade'],
        targetRules: [
            { argument: 'clipAId', capability: 'editable-clip', promptRole: 'source' },
            {
                argument: 'clipBId',
                capability: 'editable-clip',
                distinctFrom: 'clipAId',
                promptRole: 'destination',
            },
        ],
        valueRules: [
            {
                argument: 'durationBeats',
                kind: 'number-if-present',
                defaultWhenUnmentioned: 0.5,
                mayOmitWhenUnmentioned: true,
                match: 'exact',
            },
        ],
    },
    {
        actionType: 'lockClip',
        intentPhrases: ['lock clip', 'lock the clip', 'unlock clip', 'unlock the clip'],
        targetRules: [{ argument: 'clipId', capability: 'clip' }],
        valueRules: [
            {
                argument: 'locked',
                kind: 'boolean-intent',
                truePhrases: ['lock clip', 'lock the clip'],
                falsePhrases: ['unlock clip', 'unlock the clip'],
            },
        ],
    },
    {
        actionType: 'setClipLoop',
        intentPhrases: ['enable clip loop', 'disable clip loop'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable clip loop'],
                falsePhrases: ['disable clip loop'],
            },
        ],
    },
    {
        actionType: 'setClipLoopLength',
        intentPhrases: [
            'set clip loop length',
            'set the clip loop length',
            'set selected clip loop length',
            'change clip loop length',
            'change the clip loop length',
            'clip loop length',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip' }],
        valueRules: [
            {
                argument: 'loopLength',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                unit: 'beat-duration',
            },
        ],
    },
    {
        actionType: 'normalizeClip',
        intentPhrases: ['normalize clip', 'normalise clip', 'normalize the clip', 'normalise the clip'],
        targetRules: [{ argument: 'clipId', capability: 'editable-audio-clip' }],
        valueRules: [
            {
                argument: 'mode',
                kind: 'enum-if-present',
                values: ['peak', 'rms', 'lufs'],
                defaultWhenUnmentioned: 'peak',
                mayOmitWhenUnmentioned: true,
            },
            {
                argument: 'targetDb',
                kind: 'number-if-present',
                defaultWhenUnmentioned: -14,
                mayOmitWhenUnmentioned: true,
                match: 'exact',
                connector: 'to',
                keywords: ['target', 'at'],
            },
        ],
    },
    {
        actionType: 'setClipStretchMode',
        intentPhrases: [
            'set clip stretch mode',
            'set the clip stretch mode',
            'set clip to repitch',
            'set the clip to repitch',
            'set clip to timestretch',
            'set the clip to timestretch',
            'set clip stretch off',
            'set the clip stretch off',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-audio-clip' }],
        valueRules: [
            {
                argument: 'mode',
                kind: 'enum-if-present',
                values: ['off', 'repitch', 'timestretch'],
                aliases: {
                    repitch: ['re-pitch', 're pitch'],
                    timestretch: ['time-stretch', 'time stretch'],
                },
                requiredInPrompt: true,
            },
        ],
    },
    {
        actionType: 'setClipStretchRatio',
        intentPhrases: [
            'set clip stretch ratio',
            'set the clip stretch ratio',
            'time stretch clip',
            'time stretch the clip',
            'stretch clip',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-audio-clip' }],
        valueRules: [
            {
                argument: 'ratio',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                unit: 'stretch-ratio',
            },
        ],
    },
    {
        actionType: 'fitClipToBeats',
        intentPhrases: [
            'fit clip to',
            'fit the clip to',
            'fit clip to beats',
            'fit the clip to beats',
            'fit clip duration',
            'fit the clip duration',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-audio-clip' }],
        valueRules: [
            {
                argument: 'targetBeats',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                unit: 'beat-duration',
            },
        ],
    },
    {
        actionType: 'addNotes',
        intentPhrases: ['add notes', 'add midi notes'],
        targetRules: [{ argument: 'clipId', capability: 'writable-midi-clip' }],
        valueRules: [],
    },
    {
        actionType: 'editMidiNotes',
        intentPhrases: ['edit midi notes', 'rewrite midi phrase', 'reshape midi phrase'],
        targetRules: [{ argument: 'clipId', capability: 'writable-midi-clip', allowBatchLocal: false }],
        valueRules: [],
    },
    {
        actionType: 'quantizeNotes',
        intentPhrases: ['quantize notes', 'quantize midi', 'snap midi notes'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [{ argument: 'gridSize', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
    },
    {
        actionType: 'removeShortMidiOverlaps',
        intentPhrases: ['shorten overlaps', 'remove short midi overlaps', 'shorten midi overlaps'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [
            {
                argument: 'maximumOverlapMs',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
            },
        ],
    },
    {
        actionType: 'arpeggiate',
        intentPhrases: ['add a syncopated arpeggio'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [],
    },
    {
        actionType: 'createDrumPreviewBranches',
        intentPhrases: ['create three drum arrangement candidates', 'create drum preview branches'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'copyMidiArticulations',
        intentPhrases: ['copy articulation', 'copy midi articulation', 'transfer articulation'],
        targetRules: [
            { argument: 'sourceClipId', capability: 'editable-midi-clip', promptRole: 'source' },
            {
                argument: 'targetClipId',
                capability: 'editable-midi-clip',
                distinctFrom: 'sourceClipId',
                promptRole: 'destination',
            },
        ],
        valueRules: [],
    },
    {
        actionType: 'extractGroove',
        intentPhrases: [
            'extract groove',
            'extract the groove',
            'extract a groove',
            'capture the groove',
            'make a groove template',
            'create a groove template',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [],
    },
    {
        actionType: 'applyGroove',
        intentPhrases: ['apply groove', 'apply the groove', 'apply a groove', 'groove the clip', 'add swing from'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip', allowBatchLocal: false }],
        valueRules: [],
    },
    {
        actionType: 'transposeNotes',
        intentPhrases: ['transpose notes', 'transpose midi', 'shift midi notes', 'shift notes'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [{ argument: 'semitones', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
    },
    {
        actionType: 'invertNotes',
        intentPhrases: [
            'invert midi notes',
            'invert the midi notes',
            'invert notes',
            'invert the notes',
            'mirror midi pitches',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [],
    },
    {
        actionType: 'retrogradeNotes',
        intentPhrases: [
            'retrograde midi notes',
            'retrograde the midi notes',
            'retrograde notes',
            'retrograde the notes',
            'reverse midi notes',
        ],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [],
    },
    {
        actionType: 'quantizeNoteLengths',
        intentPhrases: ['quantize note lengths', 'quantize midi note lengths', 'snap midi note lengths'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [{ argument: 'gridSize', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
    },
    {
        actionType: 'scaleAllVelocities',
        intentPhrases: ['scale midi velocities', 'scale note velocities', 'multiply midi velocities'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [
            {
                argument: 'factor',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                scale: 'percentage-only',
            },
        ],
    },
    {
        actionType: 'setAllVelocities',
        intentPhrases: ['set midi velocities', 'set note velocities', 'set all velocities'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [{ argument: 'velocity', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
    },
    {
        actionType: 'scaleVelocities',
        intentPhrases: ['scale velocity curve', 'apply velocity curve', 'remap midi velocities', 'compress velocities'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [
            {
                argument: 'curve',
                kind: 'enum-if-present',
                values: ['linear', 'exponential', 'logarithmic', 's-curve', 'compress', 'expand'],
                requiredInPrompt: true,
            },
            {
                argument: 'minVelocity',
                kind: 'number-if-present',
                mayOmitWhenUnmentioned: true,
                match: 'exact',
                unit: 'velocity',
                keywords: ['min', 'minimum', 'min velocity', 'minimum velocity', 'minVelocity', 'floor'],
                connector: 'from',
            },
            {
                argument: 'maxVelocity',
                kind: 'number-if-present',
                mayOmitWhenUnmentioned: true,
                match: 'exact',
                unit: 'velocity',
                keywords: ['max', 'maximum', 'max velocity', 'maximum velocity', 'maxVelocity', 'ceiling'],
                connector: 'to',
            },
        ],
    },
    {
        actionType: 'humanizeNotes',
        intentPhrases: ['humanize notes', 'humanize midi', 'humanize the notes', 'humanize the clip'],
        targetRules: [{ argument: 'clipId', capability: 'editable-midi-clip' }],
        valueRules: [
            {
                argument: 'amount',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                scale: 'percentage-only',
            },
            {
                argument: 'velocityAmount',
                kind: 'number-if-present',
                mayOmitWhenUnmentioned: true,
                match: 'exact',
                scale: 'percentage-only',
                unit: 'velocity',
                keywords: ['velocity', 'velocity by', 'velocity amount', 'velocities', 'velocities by'],
            },
        ],
    },
    {
        actionType: 'addChordEvent',
        intentPhrases: ['add chord', 'add a chord', 'insert chord', 'insert a chord', 'place a chord'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'number-if-present', requiredInPrompt: true, match: 'exact', connector: 'beat' },
            {
                argument: 'duration',
                kind: 'number-if-present',
                mayOmitWhenUnmentioned: true,
                match: 'exact',
                unit: 'beat-length',
            },
            { argument: 'root', kind: 'pitch-class', names: PITCH_CLASS_NAMES },
            { argument: 'quality', kind: 'chord-quality', phrases: CHORD_QUALITY_PHRASES },
        ],
    },
    {
        actionType: 'clearChordTrack',
        intentPhrases: ['clear chord track', 'clear the chord track', 'remove all chords', 'delete all chords'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'toggleChordTrack',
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
    },
    {
        actionType: 'renameTrack',
        intentPhrases: ['rename'],
        targetRules: [{ argument: 'trackId', capability: 'track', promptRole: 'source' }],
        valueRules: [{ argument: 'name', kind: 'text-after-connector', connector: 'to' }],
    },
    {
        actionType: 'muteTrack',
        intentPhrases: ['mute', 'unmute'],
        targetRules: [{ argument: 'trackId', capability: 'track' }],
        valueRules: [
            {
                argument: 'muted',
                kind: 'boolean-intent',
                truePhrases: ['mute'],
                falsePhrases: ['unmute'],
            },
        ],
    },
    {
        actionType: 'soloTrack',
        intentPhrases: ['solo', 'unsolo'],
        targetRules: [{ argument: 'trackId', capability: 'track' }],
        valueRules: [
            {
                argument: 'soloed',
                kind: 'boolean-intent',
                truePhrases: ['solo'],
                falsePhrases: ['unsolo'],
            },
        ],
    },
    {
        actionType: 'selectTake',
        intentPhrases: ['select take', 'set active take', 'comp take'],
        targetRules: [{ argument: 'trackId', capability: 'track' }],
        valueRules: [],
    },
    {
        actionType: 'setSoloSafe',
        intentPhrases: ['enable solo safe', 'disable solo safe', 'make solo safe', 'remove solo safe'],
        targetRules: [{ argument: 'trackId', capability: 'track', allowBatchLocal: false }],
        valueRules: [
            {
                argument: 'soloSafe',
                kind: 'boolean-intent',
                truePhrases: ['enable solo safe', 'make solo safe'],
                falsePhrases: ['disable solo safe', 'remove solo safe'],
            },
        ],
    },
    {
        actionType: 'clearSolos',
        intentPhrases: ['clear all solos', 'unsolo all tracks', 'unsolo everything'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'armTrack',
        intentPhrases: ['arm for recording', 'arm', 'disarm'],
        targetRules: [{ argument: 'trackId', capability: 'armable-track' }],
        valueRules: [
            {
                argument: 'armed',
                kind: 'boolean-intent',
                truePhrases: ['arm for recording', 'arm'],
                falsePhrases: ['disarm'],
            },
        ],
    },
    {
        actionType: 'duplicateTrack',
        intentPhrases: ['duplicate', 'copy'],
        targetRules: [{ argument: 'trackId', capability: 'duplicable-track' }],
        valueRules: [],
    },
    {
        actionType: 'setTrackGain',
        intentPhrases: ['gain', 'volume', 'louder', 'quieter', 'raise', 'lower', 'turn up', 'turn down'],
        levelIntentPhrases: [
            'put',
            'bring up',
            'bring down',
            'bump up',
            'bump down',
            'take up',
            'take down',
            'pull up',
            'pull down',
            'nudge up',
            'nudge down',
        ],
        targetRules: [{ argument: 'trackId', capability: 'track' }],
        valueRules: [
            { argument: 'gainDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            {
                argument: 'deltaDb',
                kind: 'number-if-present',
                requiredInPrompt: true,
                levelForm: 'relative-decibel',
                qualitativeDirection: 'track-gain',
            },
            {
                argument: 'gain',
                kind: 'number-if-present',
                scale: 'unit-interval',
                levelForm: 'linear',
                qualitativeDirection: 'track-gain',
            },
        ],
    },
    {
        actionType: 'setTrackPan',
        intentPhrases: ['pan', 'left', 'right', 'center'],
        targetRules: [{ argument: 'trackId', capability: 'track' }],
        valueRules: [
            { argument: 'pan', kind: 'number-if-present', direction: 'pan', qualitativeDirection: 'track-pan' },
        ],
    },
    {
        actionType: 'setTrackColor',
        intentPhrases: ['color', 'colour'],
        targetRules: [{ argument: 'trackId', capability: 'track' }],
        valueRules: [{ argument: 'color', kind: 'string-literal' }],
    },
    {
        actionType: 'reorderTrack',
        intentPhrases: ['reorder', 'move'],
        targetRules: [{ argument: 'trackId', capability: 'track' }],
        valueRules: [{ argument: 'newIndex', kind: 'number-if-present' }],
    },
    {
        actionType: 'setTempo',
        intentPhrases: ['set tempo', 'change tempo', 'tempo'],
        targetRules: [],
        valueRules: [{ argument: 'bpm', kind: 'number-if-present' }],
    },
    {
        actionType: 'setTimeSignature',
        intentPhrases: [
            'set time signature',
            'set the time signature',
            'change time signature',
            'change the time signature',
            'set meter',
            'set the meter',
            'change meter',
            'change the meter',
        ],
        targetRules: [],
        valueRules: [{ argument: 'numerator', denominatorArgument: 'denominator', kind: 'time-signature' }],
    },
    {
        actionType: 'setPlayback',
        intentPhrases: ['play', 'start playback', 'resume playback', 'pause', 'pause playback'],
        targetRules: [],
        valueRules: [
            {
                argument: 'playing',
                kind: 'boolean-intent',
                truePhrases: ['play', 'start playback', 'resume playback'],
                falsePhrases: ['pause', 'pause playback'],
            },
        ],
    },
    {
        actionType: 'stopPlayback',
        intentPhrases: ['stop', 'stop playback', 'halt', 'halt playback'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'seekPlayhead',
        intentPhrases: ['seek playhead', 'seek the playhead', 'move playhead', 'move the playhead'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'number-if-present', connector: 'beat', match: 'exact', requiredInPrompt: true },
        ],
    },
    {
        actionType: 'addMarker',
        intentPhrases: [
            'add marker',
            'add a marker',
            'create marker',
            'create a marker',
            'place marker',
            'place a marker',
        ],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'marker-beat' },
            { argument: 'name', kind: 'marker-name' },
        ],
    },
    {
        actionType: 'removeMarker',
        intentPhrases: ['remove marker', 'remove the marker', 'delete marker', 'delete the marker'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'marker-beat' },
            { argument: 'name', kind: 'marker-reference' },
        ],
    },
    {
        actionType: 'setMarkerColor',
        intentPhrases: ['set marker color', 'set the marker color', 'change marker color', 'recolor marker'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'marker-beat' },
            { argument: 'name', kind: 'marker-reference' },
            {
                argument: 'color',
                kind: 'marker-color',
                values: ['teal', 'sage', 'amber', 'rose', 'indigo', 'coral', 'blue', 'terracotta', 'plum'],
            },
        ],
    },
    {
        actionType: 'addSection',
        intentPhrases: ['add section', 'add a section', 'create section', 'create a section'],
        targetRules: [],
        valueRules: [
            { argument: 'startBeat', kind: 'section-start-beat' },
            { argument: 'endBeat', kind: 'section-end-beat' },
            { argument: 'name', kind: 'section-name' },
        ],
    },
    {
        actionType: 'removeSection',
        intentPhrases: ['remove section', 'remove the section', 'delete section', 'delete the section'],
        targetRules: [],
        valueRules: [
            { argument: 'startBeat', kind: 'section-start-beat' },
            { argument: 'endBeat', kind: 'section-end-beat' },
            { argument: 'name', kind: 'section-reference' },
        ],
    },
    {
        actionType: 'renameSection',
        intentPhrases: ['rename section', 'rename the section'],
        targetRules: [],
        valueRules: [
            { argument: 'startBeat', kind: 'section-start-beat' },
            { argument: 'endBeat', kind: 'section-end-beat' },
            { argument: 'name', kind: 'section-reference' },
            { argument: 'newName', kind: 'section-new-name' },
        ],
    },
    {
        actionType: 'setLoopEnabled',
        intentPhrases: [
            'enable loop',
            'enable the loop',
            'enable looping',
            'disable loop',
            'disable the loop',
            'disable looping',
            'turn loop on',
            'turn loop off',
        ],
        targetRules: [],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable loop', 'enable the loop', 'enable looping', 'turn loop on'],
                falsePhrases: ['disable loop', 'disable the loop', 'disable looping', 'turn loop off'],
            },
        ],
    },
    {
        actionType: 'setLoopRegion',
        intentPhrases: ['set loop region', 'set the loop region', 'set loop', 'set the loop', 'change loop region'],
        targetRules: [],
        valueRules: [
            { argument: 'startBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'from' },
            { argument: 'endBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'to' },
        ],
    },
    {
        actionType: 'setPunchIn',
        intentPhrases: ['set punch in', 'set punch-in', 'move punch in', 'move punch-in'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'number-if-present', requiredInPrompt: true, match: 'exact', connector: 'beat' },
        ],
    },
    {
        actionType: 'setPunchOut',
        intentPhrases: ['set punch out', 'set punch-out', 'move punch out', 'move punch-out'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'number-if-present', requiredInPrompt: true, match: 'exact', connector: 'beat' },
        ],
    },
    {
        actionType: 'setPunchEnabled',
        intentPhrases: [
            'enable punch in/out',
            'disable punch in/out',
            'turn punch in/out on',
            'turn punch in/out off',
            'enable punch mode',
            'disable punch mode',
            'turn punch mode on',
            'turn punch mode off',
        ],
        targetRules: [],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable punch in/out', 'turn punch in/out on', 'enable punch mode', 'turn punch mode on'],
                falsePhrases: [
                    'disable punch in/out',
                    'turn punch in/out off',
                    'disable punch mode',
                    'turn punch mode off',
                ],
            },
        ],
    },
    {
        actionType: 'setMetronomeEnabled',
        intentPhrases: ['enable metronome', 'enable the metronome', 'disable metronome', 'disable the metronome'],
        targetRules: [],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable metronome', 'enable the metronome'],
                falsePhrases: ['disable metronome', 'disable the metronome'],
            },
        ],
    },
    {
        actionType: 'setMetronomeVolume',
        intentPhrases: [
            'set metronome volume',
            'set the metronome volume',
            'change metronome volume',
            'turn the metronome volume down',
            'turn the metronome volume up',
        ],
        targetRules: [],
        valueRules: [
            { argument: 'volumeDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            {
                argument: 'volume',
                kind: 'number-if-present',
                requiredInPrompt: true,
                scale: 'percentage-only',
                levelForm: 'linear',
            },
        ],
    },
    {
        actionType: 'toggleCountIn',
        intentPhrases: [
            'turn count-in on',
            'turn count-in off',
            'enable count-in',
            'disable count-in',
            'enable the count-in',
            'disable the count-in',
        ],
        targetRules: [],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['turn count-in on', 'enable count-in', 'enable the count-in'],
                falsePhrases: ['turn count-in off', 'disable count-in', 'disable the count-in'],
            },
        ],
    },
    {
        actionType: 'setCountInBars',
        intentPhrases: ['set count-in', 'set the count-in', 'change count-in', 'change the count-in'],
        targetRules: [],
        valueRules: [{ argument: 'bars', kind: 'number-if-present', requiredInPrompt: true, unit: 'bar-count' }],
    },
    {
        actionType: 'togglePreRoll',
        intentPhrases: [
            'turn pre-roll on',
            'turn pre-roll off',
            'enable pre-roll',
            'disable pre-roll',
            'enable the pre-roll',
            'disable the pre-roll',
        ],
        targetRules: [],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['turn pre-roll on', 'enable pre-roll', 'enable the pre-roll'],
                falsePhrases: ['turn pre-roll off', 'disable pre-roll', 'disable the pre-roll'],
            },
        ],
    },
    {
        actionType: 'setPreRollBars',
        intentPhrases: ['set pre-roll', 'set the pre-roll', 'change pre-roll', 'change the pre-roll'],
        targetRules: [],
        valueRules: [{ argument: 'bars', kind: 'number-if-present', requiredInPrompt: true, unit: 'bar-count' }],
    },
    {
        actionType: 'setMasterGain',
        intentPhrases: [
            'set master gain',
            'set the master gain',
            'change master gain',
            'set master volume',
            'set the master volume',
            'change master volume',
        ],
        levelIntentPhrases: [
            'set master',
            'set the master',
            'lower master',
            'lower the master',
            'raise master',
            'raise the master',
            'turn up master',
            'turn up the master',
            'turn down master',
            'turn down the master',
            'turn master up',
            'turn the master up',
            'turn master down',
            'turn the master down',
            'bring up master',
            'bring up the master',
            'bring down master',
            'bring down the master',
            'bring master up',
            'bring the master up',
            'bring master down',
            'bring the master down',
            'master louder',
            'master quieter',
        ],
        targetRules: [],
        valueRules: [
            { argument: 'gainDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            {
                argument: 'gain',
                kind: 'number-if-present',
                requiredInPrompt: true,
                scale: 'percentage-only',
                levelForm: 'linear',
            },
        ],
    },
    {
        actionType: 'setVcaGain',
        intentPhrases: [
            'set vca gain',
            'set the vca gain',
            'change vca gain',
            'set vca volume',
            'set the vca volume',
            'change vca volume',
        ],
        targetRules: [{ argument: 'vcaGroupId', capability: 'vca-group' }],
        valueRules: [
            { argument: 'gainDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            {
                argument: 'gain',
                kind: 'number-if-present',
                requiredInPrompt: true,
                scale: 'percentage-only',
                levelForm: 'linear',
            },
        ],
    },
    {
        actionType: 'createVcaGroup',
        intentPhrases: ['create vca group', 'add vca group'],
        targetRules: [
            {
                argument: 'trackIds',
                capability: 'vca-member-track',
                cardinality: 'many',
                promptRole: 'members',
            },
        ],
        valueRules: [
            {
                argument: 'name',
                kind: 'text-after-keyword-if-present',
                keywords: ['named', 'called'],
                requiredInPrompt: true,
            },
        ],
    },
    {
        actionType: 'assignToVca',
        intentPhrases: ['assign'],
        targetRules: [
            { argument: 'vcaGroupId', capability: 'vca-group', allowBatchLocal: false, promptRole: 'destination' },
            { argument: 'trackId', capability: 'vca-member-track', allowBatchLocal: false, promptRole: 'source' },
        ],
        valueRules: [],
    },
    {
        actionType: 'removeFromVca',
        intentPhrases: ['unassign'],
        targetRules: [{ argument: 'trackId', capability: 'vca-member-track', allowBatchLocal: false }],
        valueRules: [],
    },
    {
        actionType: 'addDevice',
        intentPhrases: ['add device', 'insert device', 'add plugin', 'insert plugin', 'add'],
        targetRules: [
            { argument: 'trackId', capability: 'device-host-track' },
            { argument: 'afterDeviceId', capability: 'device', dependsOn: 'trackId', optional: true },
        ],
        valueRules: [{ argument: 'deviceType', kind: 'string-literal' }],
    },
    {
        actionType: 'removeDevice',
        intentPhrases: ['remove device', 'delete device', 'remove plugin', 'delete plugin', 'remove', 'delete'],
        targetRules: [{ argument: 'deviceId', capability: 'device' }],
        valueRules: [],
    },
    {
        actionType: 'setDeviceParameter',
        intentPhrases: ['adjust', 'set', 'change', 'increase', 'decrease'],
        targetRules: [
            { argument: 'deviceId', capability: 'device' },
            { argument: 'paramId', capability: 'device-parameter', dependsOn: 'deviceId' },
        ],
        valueRules: [
            {
                argument: 'value',
                kind: 'number-if-present',
                qualitativeDirection: 'device-parameter',
                descriptorUnitSource: { deviceIdArgument: 'deviceId', paramIdArgument: 'paramId' },
            },
        ],
    },
    {
        actionType: 'bypassDevice',
        intentPhrases: ['bypass', 'enable', 'disable', 're-enable'],
        directionalIntent: {
            carrierPhrases: ['turn', 'switch'],
            truePhrases: ['off'],
            falsePhrases: ['on'],
        },
        targetRules: [{ argument: 'deviceId', capability: 'device' }],
        valueRules: [
            {
                argument: 'bypassed',
                kind: 'boolean-intent',
                truePhrases: ['bypass', 'disable', 'turn off', 'switch off'],
                falsePhrases: ['enable', 're-enable', 'turn on', 'switch on'],
            },
        ],
    },
    ...['addSend', 'setSend', 'removeSend'].map((actionType, index) => ({
        actionType,
        intentPhrases: [
            ['add send', 'create send', 'send', 'sends from', 'feed into'],
            ['adjust send', 'set send', 'change send'],
            ['remove send', 'delete send', 'disconnect send'],
        ][index],
        ...(actionType === 'setSend' ? { levelIntentPhrases: ['lower send to', 'raise send to'] } : {}),
        targetRules: [
            { argument: 'busId', capability: 'bus', promptRole: 'destination' },
            { argument: 'trackId', capability: 'routable-source', distinctFrom: 'busId', promptRole: 'source' },
        ],
        valueRules: [
            [
                {
                    argument: 'levelDb',
                    kind: 'number-if-present',
                    requiredInPrompt: true,
                    levelForm: 'absolute-decibel',
                },
                {
                    argument: 'deltaDb',
                    kind: 'number-if-present',
                    requiredInPrompt: true,
                    levelForm: 'relative-decibel',
                },
                { argument: 'level', kind: 'number-if-present', scale: 'unit-interval', levelForm: 'linear' },
            ],
            [
                {
                    argument: 'levelDb',
                    kind: 'number-if-present',
                    requiredInPrompt: true,
                    levelForm: 'absolute-decibel',
                },
                {
                    argument: 'deltaDb',
                    kind: 'number-if-present',
                    requiredInPrompt: true,
                    levelForm: 'relative-decibel',
                },
                { argument: 'level', kind: 'number-if-present', scale: 'unit-interval', levelForm: 'linear' },
            ],
            [],
        ][index],
    })),
    {
        actionType: 'setTrackOutput',
        intentPhrases: ['route', 'set output', 'output'],
        targetRules: [
            { argument: 'outputId', capability: 'output', promptRole: 'destination' },
            { argument: 'trackId', capability: 'routable-source', distinctFrom: 'outputId', promptRole: 'source' },
        ],
        valueRules: [],
    },
    ...['addSidechainRoute', 'removeSidechainRoute'].map((actionType, index) => ({
        actionType,
        intentPhrases: [
            ['add sidechain', 'create sidechain', 'route sidechain', 'sidechain'],
            ['remove sidechain', 'delete sidechain', 'disconnect sidechain'],
        ][index],
        targetRules: [
            { argument: 'targetTrackId', capability: 'routable-source', promptRole: 'destination' },
            {
                argument: 'sourceTrackId',
                capability: 'routable-source',
                distinctFrom: 'targetTrackId',
                promptRole: 'source',
            },
            ...(index === 0
                ? [
                      {
                          argument: 'targetDeviceId',
                          capability: 'sidechain-capable-device',
                          dependsOn: 'targetTrackId',
                          optional: true,
                      },
                  ]
                : []),
        ],
        valueRules: [],
    })),
    {
        actionType: 'addAdjustmentRegion',
        intentPhrases: ['copy the bass processing', 'copy bass processing'],
        targetRules: [{ argument: 'layerId', capability: 'adjustment-layer' }],
        valueRules: [],
    },
    {
        actionType: 'automateParameterRange',
        intentPhrases: [
            'dip',
            'duck',
            'automate',
            'lift',
            'gain lift',
            'lower every vocal send',
            'lower vocal sends',
            'lower send',
            'lower sends',
            'automate send',
        ],
        targetRules: [{ argument: 'trackId', capability: 'track', allowBatchLocal: false }],
        valueRules: [
            {
                argument: 'valueDb',
                kind: 'number-if-present',
                mayOmitWhenUnmentioned: true,
                levelForm: 'absolute-decibel',
            },
            {
                argument: 'deltaDb',
                kind: 'number-if-present',
                mayOmitWhenUnmentioned: true,
                levelForm: 'relative-decibel',
            },
        ],
    },
    {
        actionType: 'renderProjectSections',
        intentPhrases: ['render each chorus', 'render chorus', 'render section'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'addAutomationLane',
        intentPhrases: [
            'add automation lane',
            'create automation lane',
            'automate track gain',
            'automate track volume',
            'automate track pan',
            'automate track panning',
        ],
        targetRules: [{ argument: 'trackId', capability: 'track' }],
        valueRules: [{ argument: 'parameterId', kind: 'string-literal' }],
    },
    {
        actionType: 'addAutomationPoint',
        intentPhrases: ['add automation point', 'create automation point', 'set automation point'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [
            { argument: 'beat', kind: 'number-if-present', requiredInPrompt: true, connector: 'beat' },
            { argument: 'valueDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            {
                argument: 'value',
                kind: 'number-if-present',
                requiredInPrompt: true,
                scale: 'automation-lane-range',
                levelForm: 'linear',
            },
            {
                argument: 'curve',
                kind: 'enum-if-present',
                values: ['linear', 'step', 'exponential', 's-curve', 'stairs', 'smooth', 'bezier'],
            },
        ],
    },
    {
        actionType: 'setAutomationLaneEnabled',
        intentPhrases: [
            'enable automation lane',
            'enable automation',
            'disable automation lane',
            'disable automation',
            'turn automation on',
            'turn automation off',
        ],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable automation lane', 'enable automation', 'turn automation on'],
                falsePhrases: ['disable automation lane', 'disable automation', 'turn automation off'],
            },
        ],
    },
    {
        actionType: 'setAutomationMode',
        intentPhrases: [
            'set automation mode',
            'automation mode',
            'set to read',
            'set to write',
            'set to touch',
            'set to latch',
            'set to off',
            'turn automation mode off',
        ],
        targetRules: [{ argument: 'trackId', capability: 'track' }],
        valueRules: [
            {
                argument: 'mode',
                kind: 'enum-if-present',
                values: ['read', 'write', 'touch', 'latch', 'off'],
                requiredInPrompt: true,
            },
        ],
    },
    {
        actionType: 'scaleAutomation',
        intentPhrases: ['scale automation', 'multiply automation values', 'amplify automation'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [{ argument: 'factor', kind: 'number-if-present', requiredInPrompt: true }],
    },
    {
        actionType: 'stretchAutomation',
        intentPhrases: ['stretch automation', 'compress automation timing', 'expand automation timing'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [{ argument: 'factor', kind: 'number-if-present', requiredInPrompt: true }],
    },
    {
        actionType: 'invertAutomation',
        intentPhrases: ['invert automation', 'flip automation values'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [],
    },
    {
        actionType: 'reverseAutomation',
        intentPhrases: ['reverse automation', 'reverse automation timing'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [],
    },
    {
        actionType: 'thinAutomation',
        intentPhrases: ['thin automation', 'simplify automation', 'reduce automation points'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [{ argument: 'tolerance', kind: 'number-if-present', mayOmitWhenUnmentioned: true }],
    },
    {
        actionType: 'quantizeAutomation',
        intentPhrases: ['quantize automation', 'snap automation', 'quantize automation timing'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [{ argument: 'gridSize', kind: 'number-if-present', requiredInPrompt: true }],
    },
    {
        actionType: 'setYeastProcessorParam',
        intentPhrases: ['set yeast parameter', 'turn yeast knob', 'set midi effect parameter'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'setYeastArpPattern',
        intentPhrases: ['set arp pattern', 'program arpeggiator steps', 'set arpeggiator pattern'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'setYeastProcessorBypass',
        intentPhrases: ['bypass yeast processor', 'enable yeast processor', 'turn off midi effect'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'addYeastProcessor',
        intentPhrases: ['add yeast processor', 'add arpeggiator', 'add midi effect'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'removeYeastProcessor',
        intentPhrases: ['remove yeast processor', 'delete midi effect'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'reorderYeastProcessor',
        intentPhrases: ['reorder yeast processor', 'move midi effect'],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'hideTrack',
        intentPhrases: ['hide', 'unhide'],
        targetRules: [{ argument: 'trackId', capability: 'hideable-track', allowBatchLocal: false }],
        valueRules: [
            {
                argument: 'hidden',
                kind: 'boolean-intent',
                truePhrases: ['hide'],
                falsePhrases: ['unhide'],
            },
        ],
    },
    {
        actionType: 'foldTrack',
        intentPhrases: [
            'fold folder',
            'fold the folder',
            'collapse folder',
            'collapse the folder',
            'unfold folder',
            'unfold the folder',
            'expand folder',
            'expand the folder',
        ],
        targetRules: [{ argument: 'trackId', capability: 'folder-track', allowBatchLocal: false }],
        valueRules: [
            {
                argument: 'folded',
                kind: 'boolean-intent',
                truePhrases: ['fold folder', 'fold the folder', 'collapse folder', 'collapse the folder'],
                falsePhrases: ['unfold folder', 'unfold the folder', 'expand folder', 'expand the folder'],
            },
        ],
    },
    {
        actionType: 'setTrackHeight',
        intentPhrases: ['track height', 'row height', 'resize track'],
        targetRules: [{ argument: 'trackId', capability: 'track', allowBatchLocal: false }],
        valueRules: [{ argument: 'height', kind: 'number-if-present', requiredInPrompt: true }],
    },
    {
        actionType: 'disableTrack',
        intentPhrases: [
            'disable track',
            'disable the track',
            'enable track',
            'enable the track',
            'deactivate track',
            'deactivate the track',
            'activate track',
            'activate the track',
        ],
        targetRules: [{ argument: 'trackId', capability: 'disableable-track', allowBatchLocal: false }],
        valueRules: [
            {
                argument: 'disabled',
                kind: 'boolean-intent',
                truePhrases: ['disable track', 'disable the track', 'deactivate track', 'deactivate the track'],
                falsePhrases: ['enable track', 'enable the track', 'activate track', 'activate the track'],
            },
        ],
    },
    {
        actionType: 'setTrackNotes',
        intentPhrases: ['set track notes', 'set the track notes', 'set notes', 'set the notes'],
        targetRules: [{ argument: 'trackId', capability: 'track', allowBatchLocal: false }],
        valueRules: [{ argument: 'notes', kind: 'text-after-connector', connector: 'to' }],
    },
    {
        actionType: 'deleteTime',
        intentPhrases: [
            'delete time',
            'delete the time',
            'delete bars',
            'delete the bars',
            'remove time',
            'remove the time',
            'ripple delete',
        ],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'insertTime',
        intentPhrases: ['insert time', 'insert bars', 'insert empty bars', 'insert space', 'insert silence'],
        targetRules: [],
        valueRules: [
            { argument: 'durationBars', kind: 'number-if-present', requiredInPrompt: true, unit: 'bar-count' },
        ],
    },
    {
        actionType: 'duplicateTimeRange',
        intentPhrases: [
            'duplicate time range',
            'duplicate bars',
            'duplicate the bars',
            'repeat bars',
            'repeat the bars',
        ],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'addTimeSignatureChange',
        intentPhrases: [
            'add time signature change',
            'add a time signature change',
            'add meter change',
            'add a meter change',
            'insert time signature change',
            'time signature change at',
            'meter change at',
        ],
        targetRules: [],
        valueRules: [{ argument: 'numerator', denominatorArgument: 'denominator', kind: 'time-signature' }],
    },
    {
        actionType: 'removeTimeSignatureChange',
        intentPhrases: [
            'remove time signature change',
            'remove the time signature change',
            'remove meter change',
            'remove the meter change',
            'delete time signature change',
            'delete the time signature change',
            'delete the meter change',
        ],
        targetRules: [],
        valueRules: [],
    },
    {
        actionType: 'unfreezeTrack',
        intentPhrases: ['unfreeze track', 'unfreeze the track', 'unfreeze'],
        targetRules: [{ argument: 'trackId', capability: 'frozen-track', allowBatchLocal: false }],
        valueRules: [],
    },
] as const;

describe('executable command registry', () => {
    it('derives the exact duplicate-free provider tool schema and execution policy', () => {
        const schemas = getExecutableAppActionToolSchemas();
        const actual = schemas.map((schema) => {
            const policy = getAppActionExecutionPolicy(schema.function.name);
            return [
                schema.function.name,
                schema.function.description,
                schema.function.parameters.properties,
                schema.function.parameters.required,
                schema.function.parameters.additionalProperties,
                policy.classification,
                policy.risk,
                policy.requiresConfirmation,
            ];
        });

        expect(actual).toEqual(EXPECTED_COMMANDS);
    });

    it('isolates nested schema data between generated provider surfaces', () => {
        const addTrackProperties = getExecutableAppActionToolSchemas().find(
            (schema) => schema.function.name === 'addTrack'
        )?.function.parameters.properties;
        if (!addTrackProperties) {
            throw new Error('addTrack schema is unavailable');
        }
        const originalProperties = structuredClone(addTrackProperties);
        const firstNameProperty: unknown = Reflect.get(addTrackProperties, 'name');
        if (!isRecord(firstNameProperty)) {
            throw new Error('addTrack name schema is unavailable');
        }

        firstNameProperty.description = 'mutated by provider adapter';

        expect(
            getExecutableAppActionToolSchemas().find((schema) => schema.function.name === 'addTrack')?.function
                .parameters.properties
        ).toEqual(originalProperties);
    });

    it('pins the complete intent, target, and value grounding map', () => {
        const actual = EXPECTED_COMMANDS.map((command) => getExecutableAppActionGroundingRules(command[0]));

        expect(
            actual.map((grounding) => {
                if (grounding === null) {
                    throw new Error('Expected executable grounding rules.');
                }
                const {
                    mutationIdempotent: _mutationIdempotent,
                    mutationIdentityRules: _mutationIdentityRules,
                    ...rest
                } = grounding;
                return rest;
            })
        ).toEqual(EXPECTED_GROUNDING);
        expect(
            actual.every(
                (grounding) =>
                    grounding !== null &&
                    typeof grounding.mutationIdempotent === 'boolean' &&
                    Array.isArray(grounding.mutationIdentityRules)
            )
        ).toBe(true);
    });

    it('maps every provider-executable action to exactly one production handler with executable metadata', () => {
        const handlerMaps: readonly Record<string, unknown>[] = [
            getArrangementHandlers(),
            getAudioRenderingHandlers(),
            getAutomationHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getMidiNoteTransformHandlers(),
            getMidiGrooveHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
        ];

        expect(
            EXPECTED_COMMANDS.map((command) => {
                const owners = handlerMaps.filter((handlerMap) => Object.hasOwn(handlerMap, command[0]));
                const handler = owners[0]?.[command[0]];
                if (typeof handler !== 'object' || handler === null) {
                    return { actionType: command[0], ownerCount: owners.length, handler: null };
                }
                return {
                    actionType: command[0],
                    ownerCount: owners.length,
                    handler: {
                        execute: typeof Reflect.get(handler, 'execute'),
                        describe: typeof Reflect.get(handler, 'describe'),
                        undoable: typeof Reflect.get(handler, 'undoable'),
                    },
                };
            })
        ).toEqual(
            EXPECTED_COMMANDS.map((command) => ({
                actionType: command[0],
                ownerCount: 1,
                handler: { execute: 'function', describe: 'function', undoable: 'boolean' },
            }))
        );
    });
});

const RETIRED_RANGE_TOOLS = ['automateTrackGainRange', 'automateSendRange', 'automateSendRanges'];

/** Every command the index lists for an intent, across all its pages. */
function searchCommandIndex(intent: string): string[] {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
        const page = getExecutableAppActionIntentCatalog({ intent, page: cursor === undefined ? {} : { cursor } });
        names.push(...page.items.map((item) => item.name));
        cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return names;
}

/**
 * The legacy range tools stay registered for what was stored before they were retired, but no route a
 * provider plans through offers them: hosted, general planning, Explain and decision resume read the
 * tool schemas, WebLLM selects from them, grounding reads the intent vocabulary, and command-index
 * search scores the intent catalog. Each route still offers the range tool that replaced them.
 */
describe('retired range tools', () => {
    it('stay registered so stored commands naming them still execute', () => {
        const registered = getExecutableCommandRegistrations().filter((registration) =>
            RETIRED_RANGE_TOOLS.includes(registration.actionType)
        );

        expect(registered.map((registration) => [registration.actionType, registration.discoverability])).toEqual([
            ['automateSendRange', 'hidden'],
            ['automateTrackGainRange', 'hidden'],
            ['automateSendRanges', 'hidden'],
        ]);
    });

    it('are absent from the provider tool schemas', () => {
        const names = getExecutableAppActionToolSchemas().map((schema) => schema.function.name);

        expect(names).toEqual(expect.arrayContaining(['automateParameterRange', 'setTrackGain']));
        expect(names.filter((name) => RETIRED_RANGE_TOOLS.includes(name))).toEqual([]);
    });

    it('are absent from the WebLLM selection for a request that names their phrasing', () => {
        const names = selectExecutableAppActionToolSchemasForPrompt({
            toolSchemas: getExecutableAppActionToolSchemas(),
            prompt: 'Lift the Drum Bus gain by 1.5 dB in Chorus Two and lower every vocal send in the chorus',
        }).map((schema) => schema.function.name);

        expect(names).toContain('automateParameterRange');
        expect(names.filter((name) => RETIRED_RANGE_TOOLS.includes(name))).toEqual([]);
    });

    it('are absent from the grounding vocabulary', () => {
        const actionTypes: string[] = getExecutableAppActionGroundingCatalog().map((entry) => entry.actionType);

        expect(actionTypes).toEqual(expect.arrayContaining(['automateParameterRange', 'setTrackGain']));
        expect(actionTypes.filter((actionType) => RETIRED_RANGE_TOOLS.includes(actionType))).toEqual([]);
    });

    it.each(['gain lift', 'lower every vocal send', 'automate them to', 'automate send'])(
        'are absent from command-index search for "%s"',
        (intent) => {
            const names = searchCommandIndex(intent);

            expect(names).toContain('automateParameterRange');
            expect(names.filter((name) => RETIRED_RANGE_TOOLS.includes(name))).toEqual([]);
        }
    );
});
