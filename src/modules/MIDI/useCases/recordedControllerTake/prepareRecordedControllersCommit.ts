import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { type MidiCC } from '../../models/MidiNote';
import {
    type RecordedControllerBuffer,
    type RecordedRowCounts,
    recordedControllerTakeState,
} from '../../repositories/webMidi/recordedControllerTakeState';

import { endRecordedControllerTake } from './endRecordedControllerTake';
import { planRecordedControllers } from './planRecordedControllers';
import { writeRecordedControllerRows } from './writeRecordedControllerRows';

function hasCapturedPrefix(
    buffer: RecordedControllerBuffer | undefined,
    ccIds: readonly string[],
    bendIds: readonly string[]
): boolean {
    if (!buffer) {
        return true;
    }
    return (
        ccIds.every((id, index) => buffer.cc[index]?.id === id) &&
        bendIds.every((id, index) => buffer.pitchBend[index]?.id === id)
    );
}

type ConsumeBufferPrefixInput = {
    clipId: string;
    buffer: RecordedControllerBuffer | undefined;
    ccIds: readonly string[];
    bendIds: readonly string[];
    carried: RecordedRowCounts | undefined;
    stateAfterDeclared: readonly MidiCC[] | undefined;
};

function consumeBufferPrefix({
    clipId,
    buffer,
    ccIds,
    bendIds,
    carried,
    stateAfterDeclared,
}: ConsumeBufferPrefixInput): boolean {
    if (!buffer) {
        recordedControllerTakeState.buffers.delete(clipId);
        return false;
    }
    buffer.cc.splice(0, ccIds.length);
    buffer.pitchBend.splice(0, bendIds.length);
    if (carried?.declared) {
        const { insertedIds } = carried.declared;
        buffer.cc = buffer.cc.filter((row) => !insertedIds.has(row.id));
    }
    const hasSuffix = buffer.notes.length > 0 || buffer.cc.length > 0 || buffer.pitchBend.length > 0;
    if (hasSuffix && stateAfterDeclared !== undefined) {
        buffer.registeredStateAtFirstRow = stateAfterDeclared;
    } else if (!hasSuffix) {
        recordedControllerTakeState.buffers.delete(clipId);
    }
    return hasSuffix;
}

function clearCapturedSeeds(clipId: string, seeds: readonly (readonly unknown[] | undefined)[]): void {
    const state = recordedControllerTakeState;
    for (const [index, map] of [state.heldPedalSeeds, state.bendRangeSeeds, state.heldWheelSeeds].entries()) {
        if (map.get(clipId) === seeds[index]) {
            map.delete(clipId);
        }
    }
}

function isCommitOwnerValid(input: {
    clipId: string;
    root: ReturnType<typeof captureProjectRootIdentity>;
    buffer: RecordedControllerBuffer | undefined;
    currentBuffer: RecordedControllerBuffer | undefined;
    carried: ReturnType<typeof recordedControllerTakeState.carriedOverClips.get>;
}): boolean {
    const state = recordedControllerTakeState;
    if (captureProjectRootIdentity() !== input.root) {
        return false;
    }
    if (input.buffer !== undefined && input.currentBuffer !== input.buffer) {
        return false;
    }
    if (state.committedClipIds.has(input.clipId)) {
        return false;
    }
    return state.carriedOverClips.get(input.clipId) === input.carried;
}

function finalizeBufferState(
    clipId: string,
    carried: ReturnType<typeof recordedControllerTakeState.carriedOverClips.get>,
    hasSuffix: boolean
): void {
    const state = recordedControllerTakeState;
    if (!hasSuffix) {
        state.buffers.delete(clipId);
    }
    if (carried) {
        state.carriedOverClips.delete(clipId);
    }
    if (carried || hasSuffix) {
        state.openedClipIds.delete(clipId);
    } else {
        state.committedClipIds.add(clipId);
    }
}

/** Plan once; publication alone consumes this captured owner's runtime prefix. */
export function prepareRecordedControllersCommit(input: Parameters<typeof planRecordedControllers>[0]) {
    const clipId = input.clip.id;
    const root = captureProjectRootIdentity();
    const state = recordedControllerTakeState;
    const buffer = state.buffers.get(clipId);
    const carried = state.carriedOverClips.get(clipId);
    const seeds = [state.heldPedalSeeds, state.bendRangeSeeds, state.heldWheelSeeds].map((map) => map.get(clipId));
    const rows = structuredClone(planRecordedControllers(input));
    const ccIds = buffer?.cc.map((row) => row.id) ?? [];
    const bendIds = buffer?.pitchBend.map((row) => row.id) ?? [];
    const stateAfterDeclared = carried?.declared?.stateAfter;
    const commitToken = Symbol(clipId);
    state.preparedCommitClipIds.set(clipId, commitToken);
    let finished = false;

    function release(): void {
        if (state.preparedCommitClipIds.get(clipId) === commitToken) {
            state.preparedCommitClipIds.delete(clipId);
        }
    }

    async function finish(): Promise<void> {
        if (finished) {
            return;
        }
        finished = true;
        release();
        const currentBuffer = state.buffers.get(clipId);
        if (
            !isCommitOwnerValid({ clipId, root, buffer, currentBuffer, carried }) ||
            !hasCapturedPrefix(currentBuffer, ccIds, bendIds)
        ) {
            return;
        }
        const hasSuffix = consumeBufferPrefix({
            clipId,
            buffer: currentBuffer,
            ccIds,
            bendIds,
            carried,
            stateAfterDeclared,
        });
        finalizeBufferState(clipId, carried, hasSuffix);
        clearCapturedSeeds(clipId, seeds);
        if (hasSuffix && transportStore.value?.isRecording !== true) {
            await endRecordedControllerTake();
        }
    }

    return {
        rows,
        write: () => writeRecordedControllerRows({ clipId, ...rows }),
        finish,
        release,
    };
}
