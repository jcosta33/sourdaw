import { getMidiInputTrack, getMidiInputTrackOwnerId } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getTrackEligibility } from '../../stores/trackEligibility';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { armTrack } from '../../useCases/recording/armTrack';
import { getPlannedTrackState } from '../getPlannedTrackState';

import { isArmTrackSessionEntry } from './isArmTrackSessionEntry';

type ArmTrackAction = Extract<AppAction, { type: 'armTrack' }>;

function findArmTrackRefusal(action: ArmTrackAction, context: HandlerValidationContext): string | null {
    const track = getPlannedTrackState(context, action.payload.trackId);
    if (!track) {
        return `Track "${action.payload.trackId}" does not exist`;
    }
    if (action.payload.armed && !getTrackEligibility(track.kind).acceptsArm) {
        return `Track "${track.name}" cannot be record-armed`;
    }
    if (action.payload.expectedArmed !== undefined && track.armed !== action.payload.expectedArmed) {
        return `Track "${action.payload.trackId}" arm state changed after the edit this restores`;
    }
    return null;
}

function ensureMidiInputOwnerId(action: ArmTrackAction): string | null {
    if (action.payload.midiInputOwnerId === undefined) {
        action.payload.midiInputOwnerId = `arm-${crypto.randomUUID()}`;
    }
    return action.payload.midiInputOwnerId;
}

function readTrackForDescribe(action: ArmTrackAction, context: HandlerValidationContext | undefined) {
    if (context) {
        return getPlannedTrackState(context, action.payload.trackId);
    }
    return getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId) ?? null;
}

function hasExpectedMidiInputRoute(action: ArmTrackAction, trackId: string | null, ownerId: string | null): boolean {
    const trackMatches =
        action.payload.expectedMidiInputTrackId === undefined || trackId === action.payload.expectedMidiInputTrackId;
    const ownerMatches =
        action.payload.expectedMidiInputOwnerId === undefined || ownerId === action.payload.expectedMidiInputOwnerId;
    return trackMatches && ownerMatches;
}

function isArmMidiRouteNoop(action: ArmTrackAction): boolean {
    const currentMidiInputTrackId = getMidiInputTrack();
    const currentMidiInputOwnerId = getMidiInputTrackOwnerId();
    if (!hasExpectedMidiInputRoute(action, currentMidiInputTrackId, currentMidiInputOwnerId)) {
        return true;
    }
    let desiredMidiInputOwnerId: string | null = null;
    if (action.payload.midiInputOwnerId !== undefined) {
        desiredMidiInputOwnerId = action.payload.midiInputOwnerId;
    }
    return (
        currentMidiInputTrackId === action.payload.midiInputTrackId &&
        currentMidiInputOwnerId === desiredMidiInputOwnerId
    );
}

function buildExpectedPostRoute(input: {
    readonly action: ArmTrackAction;
    readonly previousTrack: { readonly id: string; readonly kind: string };
    readonly previousMidiInputTrackId: string | null;
    readonly previousMidiInputOwnerId: string | null;
    readonly midiInputOwnerId: string | null;
}): { expectedMidiInputTrackId: string | null; expectedMidiInputOwnerId: string | null } {
    const { action, previousTrack, previousMidiInputTrackId, previousMidiInputOwnerId, midiInputOwnerId } = input;
    if (!hasExpectedMidiInputRoute(action, previousMidiInputTrackId, previousMidiInputOwnerId)) {
        return {
            expectedMidiInputTrackId: previousMidiInputTrackId,
            expectedMidiInputOwnerId: previousMidiInputOwnerId,
        };
    }
    if (action.payload.midiInputTrackId !== undefined) {
        return {
            expectedMidiInputTrackId: action.payload.midiInputTrackId,
            expectedMidiInputOwnerId: midiInputOwnerId,
        };
    }
    if (action.payload.armed && previousTrack.kind === 'midi') {
        return { expectedMidiInputTrackId: previousTrack.id, expectedMidiInputOwnerId: midiInputOwnerId };
    }
    if (!action.payload.armed && previousMidiInputTrackId === previousTrack.id) {
        return { expectedMidiInputTrackId: null, expectedMidiInputOwnerId: midiInputOwnerId };
    }
    return {
        expectedMidiInputTrackId: previousMidiInputTrackId,
        expectedMidiInputOwnerId: previousMidiInputOwnerId,
    };
}

function buildRedoPayload(
    action: ArmTrackAction,
    previousTrack: { readonly id: string; readonly armed: boolean },
    midiInputOwnerId: string | null
): ArmTrackAction['payload'] {
    const payload: ArmTrackAction['payload'] = {
        trackId: previousTrack.id,
        armed: action.payload.armed,
        expectedArmed: previousTrack.armed,
        midiInputOwnerId,
    };
    if (action.payload.midiInputTrackId !== undefined) {
        payload.midiInputTrackId = action.payload.midiInputTrackId;
    }
    if (action.payload.expectedMidiInputTrackId !== undefined) {
        payload.expectedMidiInputTrackId = action.payload.expectedMidiInputTrackId;
    }
    if (action.payload.expectedMidiInputOwnerId !== undefined) {
        payload.expectedMidiInputOwnerId = action.payload.expectedMidiInputOwnerId;
    }
    return payload;
}

export const handleArmTrack = createHandler<'armTrack'>({
    // Conflicts when `expectedArmed` no longer matches the live track. Proven by
    // the `canReportConflict` registry honesty spec; undo/redo step-over (#2881/#2878) relies on it.
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedArmed !== undefined,
    validate: (action, context) => findArmTrackRefusal(action, context) === null,
    validationRefusalReason: findArmTrackRefusal,
    validateSessionEntry: isArmTrackSessionEntry,
    execute: (action) => {
        if (action.payload.expectedArmed !== undefined) {
            const liveTrack = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
            if (!liveTrack || liveTrack.armed !== action.payload.expectedArmed) {
                return { status: 'conflict' };
            }
        }
        const midiInputOwnerId = ensureMidiInputOwnerId(action);
        const runtimeEffect = armTrack(action.payload.trackId, action.payload.armed, {
            deferRuntimeEffect: true,
            midiInputTrackId: action.payload.midiInputTrackId,
            expectedMidiInputTrackId: action.payload.expectedMidiInputTrackId,
            midiInputOwnerId,
            expectedMidiInputOwnerId: action.payload.expectedMidiInputOwnerId,
        });
        if (!runtimeEffect) {
            return { status: 'no-write' };
        }
        return {
            status: 'written',
            afterCommit: runtimeEffect.afterCommit,
            afterAmbiguousCommit: runtimeEffect.afterAmbiguousCommit,
        };
    },
    isNoop: (action) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        if (!track) {
            return false;
        }
        if (action.payload.expectedArmed !== undefined && track.armed !== action.payload.expectedArmed) {
            return false;
        }
        if (track.armed !== action.payload.armed) {
            return false;
        }
        if (action.payload.midiInputTrackId === undefined) {
            return true;
        }
        return isArmMidiRouteNoop(action);
    },
    describe: (action, context) => {
        let midiInputOwnerId = action.payload.midiInputOwnerId ?? null;
        if (action.payload.expectedArmed === undefined) {
            midiInputOwnerId = ensureMidiInputOwnerId(action);
        }
        const label = action.payload.armed ? 'Arm track' : 'Disarm track';
        const previousTrack = readTrackForDescribe(action, context);
        if (!previousTrack) {
            return { label, inverseAction: null };
        }
        const previousMidiInputTrackId = getMidiInputTrack();
        const previousMidiInputOwnerId = getMidiInputTrackOwnerId();
        const { expectedMidiInputTrackId, expectedMidiInputOwnerId } = buildExpectedPostRoute({
            action,
            previousTrack,
            previousMidiInputTrackId,
            previousMidiInputOwnerId,
            midiInputOwnerId,
        });

        return {
            label,
            inverseAction: {
                type: 'armTrack',
                payload: {
                    trackId: previousTrack.id,
                    armed: previousTrack.armed,
                    expectedArmed: action.payload.armed,
                    midiInputTrackId: previousMidiInputTrackId,
                    expectedMidiInputTrackId,
                    midiInputOwnerId: previousMidiInputOwnerId,
                    expectedMidiInputOwnerId,
                },
            },
            redoAction: {
                type: 'armTrack',
                payload: buildRedoPayload(action, previousTrack, midiInputOwnerId),
            },
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    // `docs/manual/02-concepts.md` names arming as *the* mixer control that
    // records, so that a user seeing "Arm track" in the history panel does not
    // read it as evidence the rest of the strip is covered. That sentence is
    // load-bearing in the other direction too: if arming ever stops recording,
    // the page becomes wrong about the one exception it bothers to print.
    undoable: true,
});
