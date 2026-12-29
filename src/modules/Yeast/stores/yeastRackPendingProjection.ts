import { valuesEqual } from '#/utils/structuralEquality';

import { type YeastState } from '../models/YeastState';

import { encodeRack, type RackCrdtState } from './yeastRackCodec';
import { decodeProcessors, resolveYeastRackFor } from './yeastRackSlotFormat';
import { lastDeviceRackWrite, rebaseRackWriteIntents, type RackWriteIntent } from './yeastRackWriteIntents';

/**
 * The pending rack writes the caller may see, oldest first. A write reaches `decodedRacks` only at
 * commit, and a rollback drops it from its journal. Inside a scoped transaction these are that
 * transaction's writes and the unscoped write's, so every rack it projects — viewed or not — excludes
 * another open transaction's uncommitted edit; outside every transaction (a selection change during an
 * action's `await`) they are every owner's, which also survives a later write that journals nothing
 * becoming the visible one.
 */
export function orderPendingRackWrites(groups: readonly (readonly RackWriteIntent[])[]): readonly RackWriteIntent[] {
    // The storage orders journals by each owner's latest revision, so one owner's older write can sort
    // after another's newer one; the authoring sequence restores the order the writes happened in.
    return groups.flat().toSorted((left, right) => left.sequence - right.sequence);
}

/**
 * A device's rack as stored, with every pending write that addresses it replayed over the
 * decoded rack in authoring order. The newest write is only a view of the last set: its base
 * already contains earlier journal edits, so replaying it alone would treat that base as the
 * authority and drop them.
 */
export function projectPendingRackView(input: {
    deviceId: string | null;
    journals: readonly (readonly RackWriteIntent[])[];
    decodedRacks: ReadonlyMap<string, RackCrdtState>;
    firstYeastDeviceId: string | null;
    localState: YeastState | null;
    buildView: (rack: RackCrdtState | undefined) => YeastState;
}): YeastState {
    const { deviceId, journals, decodedRacks, firstYeastDeviceId, localState, buildView } = input;
    const baseline = resolveYeastRackFor(decodedRacks, deviceId, firstYeastDeviceId);
    if (deviceId === null) {
        return buildView(baseline);
    }
    const authored = orderPendingRackWrites(journals).filter(
        (intent) => intent.kind !== 'remove' && intent.deviceId === deviceId
    );
    const intents = rebaseRackWriteIntents(authored, () => decodeProcessors(baseline));
    const processors = lastDeviceRackWrite(intents, deviceId);
    let view: YeastState;
    if (processors) {
        view = buildView(encodeRack(processors));
    } else {
        view = buildView(baseline);
    }
    if (localState !== null && valuesEqual(localState, view)) {
        return localState;
    }
    return view;
}
