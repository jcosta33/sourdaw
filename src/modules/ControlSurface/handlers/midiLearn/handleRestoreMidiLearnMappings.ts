import { logger } from '#/infra/logger/appLogger';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { type MidiLearnMappingsActionSnapshot } from '../../events/controlSurfaceAppActions';
import {
    midiLearnStore,
    type LearningTarget,
    type MidiLearnState,
    type MidiMapping,
    type MidiMappingScaleMode,
} from '../../stores/midiLearnStore';
import { getMidiLearnDependencies } from '../../useCases/midiLearn/getMidiLearnDependencies';
import { type MidiLearnParameterRange } from '../../useCases/midiLearn/midiLearnDependencies';

type MidiLearnMutationAction = Extract<AppAction, { type: 'completeMidiLearn' | 'removeMidiMapping' }>;

function snapshotMappings(mappings: readonly MidiMapping[]): MidiLearnMappingsActionSnapshot {
    return { mappings: mappings.map((mapping) => ({ ...mapping })) };
}

function cloneSnapshotMappings(snapshot: MidiLearnMappingsActionSnapshot): MidiMapping[] {
    return snapshot.mappings.map((mapping) => ({ ...mapping }));
}

/**
 * Default per-target value contract for MIDI Learn. Ranges mirror the real
 * param contracts each target writes to:
 *  - `trackGain`  → `setTrackGain` clamps [0, {@link FADER_MAX_GAIN}] (linear
 *    amplitude, the same +6 dB headroom the track fader itself allows), with a
 *    perceptual `log` taper.
 *  - `trackPan`   → `setTrackPan` clamps [-50, 50] (linear, symmetric).
 *  - `deviceParam` / `fermenterGlobalParam` → resolved at learn time from the
 *    parameter's declared physical `[min, max]` and `scaling` via the
 *    DI seam, falling back to `[0, 1]` linear only when no descriptor contract
 *    can be resolved.
 */
const RANGE_BY_TARGET_TYPE: Record<
    'trackGain' | 'trackPan' | 'deviceParam' | 'fermenterGlobalParam',
    { min: number; max: number; scaleMode: MidiMappingScaleMode }
> = {
    trackGain: { min: 0, max: FADER_MAX_GAIN, scaleMode: 'log' },
    trackPan: { min: -50, max: 50, scaleMode: 'linear' },
    deviceParam: { min: 0, max: 1, scaleMode: 'linear' },
    fermenterGlobalParam: { min: 0, max: 1, scaleMode: 'linear' },
};

function isValidParameterRange(range: MidiLearnParameterRange | null | undefined): range is MidiLearnParameterRange {
    return (
        range !== null &&
        range !== undefined &&
        Number.isFinite(range.min) &&
        Number.isFinite(range.max) &&
        range.max > range.min
    );
}

function resolveLearnedRange(target: LearningTarget): MidiLearnParameterRange | null {
    const deps = getMidiLearnDependencies();
    if (!target.paramId) {
        return null;
    }

    if (target.targetType === 'deviceParam') {
        if (!target.deviceId) {
            return null;
        }
        return deps.resolveDeviceParameterRange({
            deviceId: target.deviceId,
            paramId: target.paramId,
            trackId: target.trackId,
        });
    }

    if (target.targetType === 'fermenterGlobalParam') {
        return deps.resolveFermenterParameterRange(target.paramId);
    }

    return null;
}

function resolveTargetRange(target: LearningTarget): { min: number; max: number; scaleMode: MidiMappingScaleMode } {
    if (target.targetType !== 'deviceParam' && target.targetType !== 'fermenterGlobalParam') {
        return RANGE_BY_TARGET_TYPE[target.targetType];
    }

    const resolved = resolveLearnedRange(target);
    if (!isValidParameterRange(resolved)) {
        return RANGE_BY_TARGET_TYPE[target.targetType];
    }

    return {
        min: resolved.min,
        max: resolved.max,
        scaleMode: resolved.scaleMode ?? 'linear',
    };
}

/**
 * Project the mapping table forward for a MIDI Learn mutation, without
 * touching the store. Shared between `describe()` (which snapshots the
 * post-mutation state as the undo entry's conflict-check `expected`) and
 * `execute()` (which performs the real write) so the two can never drift.
 *
 * `completeMidiLearn`'s new mapping id is decided by the dispatcher and
 * carried in the action payload (`payload.mappingId`) rather than generated
 * here — `describe()` runs before `execute()` on the same action instance, so
 * a random id minted inside this projection would produce a different value on
 * each call and the conflict check would never match.
 */
function projectMappings(state: MidiLearnState, action: MidiLearnMutationAction): MidiMapping[] {
    if (action.type === 'completeMidiLearn') {
        if (!state.isLearning || !state.learningTarget) {
            return state.mappings;
        }

        const target = state.learningTarget;
        const defaults = resolveTargetRange(target);
        const mapping: MidiMapping = {
            id: action.payload.mappingId,
            channel: action.payload.channel,
            cc: action.payload.cc,
            targetType: target.targetType,
            trackId: target.trackId,
            deviceId: target.deviceId,
            paramId: target.paramId,
            minValue: defaults.min,
            maxValue: defaults.max,
            scaleMode: defaults.scaleMode,
        };

        const existingIndex = state.mappings.findIndex(
            (candidate) => candidate.channel === action.payload.channel && candidate.cc === action.payload.cc
        );
        const mappings = [...state.mappings];
        if (existingIndex >= 0) {
            mappings[existingIndex] = mapping;
        } else {
            mappings.push(mapping);
        }
        return mappings;
    }

    return state.mappings.filter((mapping) => mapping.id !== action.payload.mappingId);
}

function projectPrefixState(
    state: MidiLearnState,
    context: Partial<Pick<HandlerValidationContext, 'actions' | 'actionIndex'>> | undefined
): MidiLearnState | null {
    if (!context?.actions || context.actionIndex === undefined || context.actionIndex <= 0) {
        return state;
    }

    let projected = state;
    for (const prior of context.actions.slice(0, context.actionIndex)) {
        if (prior.type === 'removeMidiMapping') {
            projected = { ...projected, mappings: projectMappings(projected, prior) };
        } else if (prior.type === 'completeMidiLearn') {
            projected = {
                ...projected,
                mappings: projectMappings(projected, prior),
                isLearning: false,
                learningTarget: null,
            };
        } else if (prior.type === 'restoreMidiLearnMappings') {
            if (!jsonValuesEqual(snapshotMappings(projected.mappings), prior.payload.expected)) {
                return null;
            }
            projected = { ...projected, mappings: cloneSnapshotMappings(prior.payload.replacement) };
        }
    }
    return projected;
}

function matchesExpectedMappings(
    action: Extract<AppAction, { type: 'restoreMidiLearnMappings' }>,
    context?: Partial<Pick<HandlerValidationContext, 'actions' | 'actionIndex'>>
): boolean {
    const state = midiLearnStore.value;
    if (!state) {
        return false;
    }
    const projected = projectPrefixState(state, context);
    if (!projected) {
        return false;
    }
    return jsonValuesEqual(snapshotMappings(projected.mappings), action.payload.expected);
}

export const handleCompleteMidiLearn = createHandler<'completeMidiLearn'>({
    execute: (action) => {
        const state = midiLearnStore.value;
        if (!state || !state.isLearning || !state.learningTarget) {
            return { status: 'no-write' };
        }

        logger.info(
            `MIDI Learn complete: CC ${String(action.payload.cc)} ch ${String(action.payload.channel)} → ${state.learningTarget.targetType}`
        );

        midiLearnStore.set({
            ...state,
            mappings: projectMappings(state, action),
            isLearning: false,
            learningTarget: null,
        });
        return { status: 'written' };
    },
    describe: (action) => {
        const state = midiLearnStore.value;
        if (!state) {
            return { label: 'Learn MIDI mapping' };
        }
        const before = snapshotMappings(state.mappings);
        const after = snapshotMappings(projectMappings(state, action));
        return {
            label: `Learn MIDI mapping (CC ${String(action.payload.cc)} ch ${String(action.payload.channel)})`,
            inverseAction: {
                type: 'restoreMidiLearnMappings',
                payload: {
                    expected: after,
                    replacement: before,
                },
            },
            redoAction: {
                type: 'restoreMidiLearnMappings',
                payload: {
                    expected: before,
                    replacement: after,
                },
            },
        };
    },
    isNoop: () => {
        const state = midiLearnStore.value;
        return !state || !state.isLearning || !state.learningTarget;
    },
    undoable: true,
});

export const handleRemoveMidiMapping = createHandler<'removeMidiMapping'>({
    execute: (action) => {
        const state = midiLearnStore.value;
        if (!state) {
            return { status: 'no-write' };
        }
        const mappings = projectMappings(state, action);
        if (mappings.length === state.mappings.length) {
            return { status: 'no-write' };
        }

        logger.info(`MIDI Learn: removed mapping ${action.payload.mappingId}`);

        midiLearnStore.set({ ...state, mappings });
        return { status: 'written' };
    },
    describe: (action, context) => {
        const state = midiLearnStore.value;
        if (!state) {
            return { label: 'Remove MIDI mapping' };
        }
        const beforeState = projectPrefixState(state, context);
        if (!beforeState) {
            return { label: 'Remove MIDI mapping' };
        }
        const before = snapshotMappings(beforeState.mappings);
        const after = snapshotMappings(projectMappings(beforeState, action));
        return {
            label: 'Remove MIDI mapping',
            inverseAction: {
                type: 'restoreMidiLearnMappings',
                payload: {
                    expected: after,
                    replacement: before,
                },
            },
            redoAction: {
                type: 'restoreMidiLearnMappings',
                payload: {
                    expected: before,
                    replacement: after,
                },
            },
        };
    },
    validate: (_action, context) => {
        const state = midiLearnStore.value;
        return state !== null && projectPrefixState(state, context) !== null;
    },
    isNoop: (action, context) => {
        const state = midiLearnStore.value;
        if (!state) {
            return true;
        }
        const beforeState = projectPrefixState(state, context);
        if (!beforeState) {
            return false;
        }
        return !beforeState.mappings.some((mapping) => mapping.id === action.payload.mappingId);
    },
    undoable: true,
});

/**
 * Restore a mapping table snapshot — the shared inverse action for
 * `completeMidiLearn` and `removeMidiMapping` undo. Conflict-checked: only
 * applies when the live table still matches what the original mutation is
 * expected to have produced, so an undo can't silently clobber a concurrent
 * collaborator edit.
 */
export const handleRestoreMidiLearnMappings = createHandler<'restoreMidiLearnMappings'>({
    canReportConflict: true,
    validate: (action, context) => matchesExpectedMappings(action, context),
    canReapplyAfterDivergence: (action, context) => matchesExpectedMappings(action, context),
    execute: (action) => {
        const state = midiLearnStore.value;
        if (!state) {
            return { status: 'no-write' };
        }

        if (!matchesExpectedMappings(action)) {
            return { status: 'conflict' };
        }

        midiLearnStore.set({ ...state, mappings: cloneSnapshotMappings(action.payload.replacement) });
        return { status: 'written' };
    },
    describe: (action) => ({
        label: 'Restore MIDI mappings',
        inverseAction: {
            type: 'restoreMidiLearnMappings',
            payload: { expected: action.payload.replacement, replacement: action.payload.expected },
        },
    }),
    undoable: true,
});
