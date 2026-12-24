import { getMidiInputTrack, getMidiInputTrackOwnerId } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getTrackEligibility } from '../../stores/trackEligibility';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { armTrack } from '../../useCases/recording/armTrack';
import { getPlannedTrackState } from '../getPlannedTrackState';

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

export const handleArmTrack = createHandler<'armTrack'>({
    // Conflicts when `expectedArmed` no longer matches the live track. Proven by
    // the `canReportConflict` registry honesty spec; undo/redo step-over (#2881/#2878) relies on it.
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedArmed !== undefined,
    validate: (action, context) => findArmTrackRefusal(action, context) === null,
    validationRefusalReason: findArmTrackRefusal,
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
        if (action.payload.expectedArmed !== undefined && (!track || track.armed !== action.payload.expectedArmed)) {
            return false;
        }
        if (!track || track.armed !== action.payload.armed) {
            return false;
        }
        if (action.payload.midiInputTrackId === undefined) {
            return true;
        }

        const currentMidiInputTrackId = getMidiInputTrack();
        const currentMidiInputOwnerId = getMidiInputTrackOwnerId();
        if (
            action.payload.expectedMidiInputTrackId !== undefined &&
            currentMidiInputTrackId !== action.payload.expectedMidiInputTrackId
        ) {
            return true;
        }
        if (
            action.payload.expectedMidiInputOwnerId !== undefined &&
            currentMidiInputOwnerId !== action.payload.expectedMidiInputOwnerId
        ) {
            return true;
        }
        const desiredMidiInputOwnerId =
            action.payload.midiInputOwnerId === undefined ? null : action.payload.midiInputOwnerId;
        return (
            currentMidiInputTrackId === action.payload.midiInputTrackId &&
            currentMidiInputOwnerId === desiredMidiInputOwnerId
        );
    },
    describe: (action, context) => {
        const midiInputOwnerId = ensureMidiInputOwnerId(action);
        const previousTrack = context
            ? getPlannedTrackState(context, action.payload.trackId)
            : getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        const previousMidiInputTrackId = getMidiInputTrack();
        const previousMidiInputOwnerId = getMidiInputTrackOwnerId();
        let expectedMidiInputTrackId = previousMidiInputTrackId;
        let expectedMidiInputOwnerId = previousMidiInputOwnerId;
        const expectedRouteMatches =
            (action.payload.expectedMidiInputTrackId === undefined ||
                previousMidiInputTrackId === action.payload.expectedMidiInputTrackId) &&
            (action.payload.expectedMidiInputOwnerId === undefined ||
                previousMidiInputOwnerId === action.payload.expectedMidiInputOwnerId);
        if (previousTrack && expectedRouteMatches) {
            let changesRuntimeRoute = false;
            if (action.payload.midiInputTrackId !== undefined) {
                expectedMidiInputTrackId = action.payload.midiInputTrackId;
                changesRuntimeRoute = true;
            } else if (action.payload.armed && previousTrack.kind === 'midi') {
                expectedMidiInputTrackId = previousTrack.id;
                changesRuntimeRoute = true;
            } else if (!action.payload.armed && previousMidiInputTrackId === previousTrack.id) {
                expectedMidiInputTrackId = null;
                changesRuntimeRoute = true;
            }
            if (changesRuntimeRoute) {
                expectedMidiInputOwnerId = midiInputOwnerId;
            }
        }

        return {
            label: action.payload.armed ? 'Arm track' : 'Disarm track',
            inverseAction: previousTrack
                ? {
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
                  }
                : null,
            redoAction: previousTrack
                ? {
                      type: 'armTrack',
                      payload: {
                          trackId: previousTrack.id,
                          armed: action.payload.armed,
                          expectedArmed: previousTrack.armed,
                          ...(action.payload.midiInputTrackId !== undefined
                              ? { midiInputTrackId: action.payload.midiInputTrackId }
                              : {}),
                          ...(action.payload.expectedMidiInputTrackId !== undefined
                              ? { expectedMidiInputTrackId: action.payload.expectedMidiInputTrackId }
                              : {}),
                          midiInputOwnerId,
                          ...(action.payload.expectedMidiInputOwnerId !== undefined
                              ? { expectedMidiInputOwnerId: action.payload.expectedMidiInputOwnerId }
                              : {}),
                      },
                  }
                : undefined,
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
