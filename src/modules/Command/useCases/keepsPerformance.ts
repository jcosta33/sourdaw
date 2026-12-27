import { type AppActionType } from '#/utils/handlerContract';

import { getExecutableAppActionEffect } from './executableAppActionEffects';

type ActionEffect = NonNullable<ReturnType<typeof getExecutableAppActionEffect>>;
type EffectDimension = ActionEffect['dimensions'][number];

/** The parts of a compiled command that decide whether its batch leaves the performance in place. */
type PerformanceCommand = {
    operation: string;
    arguments: Readonly<Record<string, unknown>>;
};

/** Writes that change how the material sounds. Monitoring is left out: a mute or a solo decides what plays. */
const SOUND_ONLY_DIMENSIONS: ReadonlySet<EffectDimension> = new Set([
    'processing',
    'routing',
    'automation',
    'master',
    'cosmetic',
    'protection',
]);

// Command declares a Yeast rack edit as processing, but its processors arpeggiate, repeat and shift notes.
// Removing or bypassing the device that holds the rack drops or silences that note generation too.
const YEAST_RACK_OPERATIONS: ReadonlySet<string> = new Set([
    'addYeastProcessor',
    'removeYeastProcessor',
    'reorderYeastProcessor',
    'setYeastArpPattern',
    'setYeastProcessorBypass',
    'setYeastProcessorParam',
] satisfies AppActionType[]);
const YEAST_RACK_DEVICE_OPERATIONS: ReadonlySet<string> = new Set([
    'removeDevice',
    'bypassDevice',
] satisfies AppActionType[]);

// A Toaster's swing parameter is read through getToasterSwingOffsetBeats when notes are scheduled,
// so an edit to a device-parameter lane can change when the material plays. Command declares the
// whole automation family under the automation dimension alone. Levain's humanize and ensembleTiming
// delay fresh attacks, and Toaster's swing moves scheduled notes, through the same parameter write.
const TIMING_AUTOMATION_OPERATIONS: ReadonlySet<string> = new Set([
    'automateParameterRange',
    'addAutomationLane',
    'addAutomationPoint',
    'setAutomationLaneEnabled',
    'setAutomationMode',
    'scaleAutomation',
    'stretchAutomation',
    'invertAutomation',
    'reverseAutomation',
    'thinAutomation',
    'quantizeAutomation',
] satisfies AppActionType[]);
const TIMING_DEVICE_PARAMETERS: ReadonlySet<string> = new Set(['humanize', 'ensembleTiming', 'swing']);
// A new Levain starts with humanize 0.5, which delays fresh note starts, though addDevice declares
// only the processing dimension. The registry accepts a device's display name as well as its id.
const TIMING_ADDED_DEVICE_TYPES: ReadonlySet<string> = new Set(['levain']);

// Command declares these under a dimension broader than what they do: the material already there plays
// where and when it did. `splitClip` is not one, since splitting a MIDI clip shortens a note straddling
// the cut and starts its remainder as a new note-on there. `reorderTrack` is not one, since a Toaster's
// child tracks take their pads by order.
const MATERIAL_IN_PLACE_OPERATIONS: ReadonlySet<string> = new Set([
    'addMarker',
    'addSection',
    'addTrack',
    'createBus',
    'normalizeClip',
    'removeMarker',
    'removeSection',
    'renameClip',
    'renameSection',
    'renameTrack',
    'selectTake',
    'setClipFade',
    'setClipGain',
] satisfies AppActionType[]);

function readsTimingDeviceParameter(command: PerformanceCommand): boolean {
    if (command.operation !== 'setDeviceParameter') {
        return false;
    }
    const paramId = command.arguments.paramId;
    return typeof paramId === 'string' && TIMING_DEVICE_PARAMETERS.has(paramId);
}

function addsTimingDevice(command: PerformanceCommand): boolean {
    if (command.operation !== 'addDevice') {
        return false;
    }
    const deviceType = command.arguments.deviceType;
    return typeof deviceType === 'string' && TIMING_ADDED_DEVICE_TYPES.has(deviceType.toLowerCase());
}

function keepsCommandPerformance(command: string | PerformanceCommand): boolean {
    const operation = typeof command === 'string' ? command : command.operation;
    if (YEAST_RACK_OPERATIONS.has(operation) || YEAST_RACK_DEVICE_OPERATIONS.has(operation)) {
        return false;
    }
    if (TIMING_AUTOMATION_OPERATIONS.has(operation)) {
        return false;
    }
    if (typeof command !== 'string' && readsTimingDeviceParameter(command)) {
        return false;
    }
    if (typeof command !== 'string' && addsTimingDevice(command)) {
        return false;
    }
    if (MATERIAL_IN_PLACE_OPERATIONS.has(operation)) {
        return true;
    }
    const effect = getExecutableAppActionEffect(operation);
    if (effect === null) {
        return false;
    }
    // Waking a folder's live strips reaches outside the project and changes nothing a render plays.
    const conditional = (effect.conditional ?? []).filter((entry) => entry.when !== 'folder-strip-activation');
    const dimensions = [...effect.dimensions, ...conditional.map((entry) => entry.dimension)];
    return dimensions.every((dimension) => SOUND_ONLY_DIMENSIONS.has(dimension));
}

/** Whether these operation names, or the commands' operations and arguments, leave what plays, and when, as it was. */
export function keepsPerformance(commands: readonly (string | PerformanceCommand)[]): boolean {
    return commands.every(keepsCommandPerformance);
}
