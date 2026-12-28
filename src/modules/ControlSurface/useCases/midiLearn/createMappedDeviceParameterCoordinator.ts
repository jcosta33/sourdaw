import { type beginMappedDeviceParameterGesture } from '#/modules/Arrangement/useCases';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

type Gesture = NonNullable<ReturnType<typeof beginMappedDeviceParameterGesture>>;
type Witness = ReturnType<Gesture['readWitness']>;
type Receipt = Map<string, NonNullable<Witness>>;
type Member = {
    key: string;
    gesture: Gesture;
    burst: Burst;
};
type Burst = {
    key: string;
    runtimeOwner: symbol;
    members: Map<string, Member>;
    predecessors: Map<string, Burst>;
    outcome?: Receipt;
    done: Promise<void>;
    resolve: () => void;
    timer?: ReturnType<typeof setTimeout>;
};

function affectedKey(gesture: Gesture, paramId: string): string {
    return JSON.stringify([gesture.target.trackId, gesture.target.deviceId, paramId]);
}

function prepareBurstActions(members: Member[]) {
    const actions: AppAction[] = [];
    const authorities = new Map<
        string,
        Extract<ReturnType<Gesture['plan']>, { kind: 'action' }>['deviceParameterRuntimeAuthority']
    >();
    for (const member of members) {
        const planned = member.gesture.plan(actions);
        if (planned.kind === 'unavailable') {
            return undefined;
        }
        if (planned.kind === 'action') {
            actions.push(planned.action);
            authorities.set(member.key, planned.deviceParameterRuntimeAuthority);
        }
    }
    const expected = new Map<Member, Map<string, NonNullable<ReturnType<Gesture['plannedValue']>>>>();
    for (const member of members) {
        const values = new Map<string, NonNullable<ReturnType<Gesture['plannedValue']>>>();
        for (const id of member.gesture.affectedParamIds) {
            const planned = member.gesture.plannedValue(actions, id);
            if (!planned) {
                return undefined;
            }
            values.set(id, planned);
        }
        expected.set(member, values);
    }
    return { actions, authorities, expected };
}

function observeCommittedWitnesses(
    members: Member[],
    expected: NonNullable<ReturnType<typeof prepareBurstActions>>['expected']
) {
    const results: Receipt = new Map();
    for (const member of members) {
        for (const id of member.gesture.affectedParamIds) {
            const witness = member.gesture.readAffectedWitness(id);
            const planned = expected.get(member)?.get(id);
            if (
                !witness ||
                !planned ||
                witness.present !== planned.present ||
                !Object.is(witness.value, planned.value)
            ) {
                return undefined;
            }
            results.set(affectedKey(member.gesture, id), witness);
        }
    }
    return results;
}

async function executeMappedActions(
    members: Member[],
    prepared: NonNullable<ReturnType<typeof prepareBurstActions>>,
    isRecognizedOwner: (member: Member) => boolean
): Promise<Receipt | undefined> {
    const { actions, authorities, expected } = prepared;
    let receipt: Receipt | undefined;
    function observe() {
        receipt = observeCommittedWitnesses(members, expected);
    }
    function authorizeFirstHandler() {
        if (
            members.every(
                (member) => member.gesture.matches(member.gesture.expectedWitness()) && isRecognizedOwner(member)
            )
        ) {
            return null;
        }
        return 'MIDI parameter target changed before the gesture could be applied';
    }
    function authorityFor(action: AppAction) {
        if (action.type !== 'setDeviceParameter') {
            return undefined;
        }
        return authorities.get(JSON.stringify([action.payload.deviceId, action.payload.paramId]));
    }
    if (actions.length === 1) {
        const action = actions[0];
        if (!action) {
            return undefined;
        }
        await executeUserAppAction(action, {
            shouldExecute: () => members.every((member) => member.gesture.isProjectCurrent()),
            authorizeFirstHandler,
            deviceParameterRuntimeAuthority: authorityFor(action),
            onCommitted: observe,
        });
    } else {
        await executeUserAppActionBatch(actions, {
            shouldExecute: () => members.every((member) => member.gesture.isProjectCurrent()),
            authorizeFirstHandler,
            deviceParameterRuntimeAuthority: authorityFor,
            onCommitted: (committed) => {
                if (
                    committed.length === actions.length &&
                    committed.every((action, index) => action === actions[index])
                ) {
                    observe();
                }
            },
        });
    }
    return receipt;
}

function refreshWitness(member: Member): boolean {
    const receipt: Receipt = new Map();
    for (const id of member.gesture.affectedParamIds) {
        const predecessor = member.burst.predecessors.get(affectedKey(member.gesture, id));
        const witness = predecessor?.outcome?.get(affectedKey(member.gesture, id));
        if (witness) {
            receipt.set(id, witness);
        }
    }
    if (receipt.size === 0) {
        return member.gesture.matches(member.gesture.expectedWitness());
    }
    return member.gesture.rebaseWithReceipt(receipt);
}

function isRecognizedOwner(member: Member, latest: Map<string, Member>): boolean {
    if (member.gesture.canSettlePreview()) {
        return true;
    }
    const paramId = member.gesture.target.paramId;
    const key = affectedKey(member.gesture, paramId);
    const current = latest.get(key);
    if (!current) {
        return false;
    }
    let ownsTarget: boolean;
    if (current.gesture.target.paramId === paramId) {
        ownsTarget = current.gesture.canSettlePreview();
    } else {
        ownsTarget = current.gesture.ownsRuntime(paramId);
    }
    if (!ownsTarget) {
        return false;
    }
    let ancestor: Burst | undefined = current.burst;
    while (ancestor && ancestor !== member.burst) {
        ancestor = ancestor.predecessors.get(key);
    }
    return ancestor === member.burst;
}

function canSettleBurst(burst: Burst, members: Member[], latest: Map<string, Member>): boolean {
    for (const member of members) {
        for (const id of member.gesture.affectedParamIds) {
            const predecessor = burst.predecessors.get(affectedKey(member.gesture, id));
            if (predecessor && !predecessor.outcome) {
                return false;
            }
        }
        if (!refreshWitness(member) || !isRecognizedOwner(member, latest)) {
            return false;
        }
    }
    return true;
}

function finishSettledBurst(
    burst: Burst,
    members: Member[],
    { pending, latest }: { pending: Map<string, Burst>; latest: Map<string, Member> }
): void {
    for (const member of members) {
        try {
            member.gesture.finish();
        } catch (error) {
            notifyUser(error instanceof Error ? error.message : 'MIDI parameter cleanup failed', 'error');
        }
        for (const id of member.gesture.affectedParamIds) {
            const key = affectedKey(member.gesture, id);
            if (pending.get(key) === burst) {
                pending.delete(key);
            }
            if (latest.get(key) === member) {
                latest.delete(key);
            }
        }
    }
    burst.resolve();
}

type CoordinatorState = {
    begin: typeof beginMappedDeviceParameterGesture;
    bursts: Map<string, Burst>;
    pending: Map<string, Burst>;
    latest: Map<string, Member>;
    tail: Promise<void>;
};
type Sample = { channel: number; cc: number; deviceId: string; paramId: string; value: number };

async function settle(state: CoordinatorState, burst: Burst): Promise<void> {
    const members = [...burst.members.values()];
    let outcome: Receipt | undefined;
    try {
        if (!canSettleBurst(burst, members, state.latest)) {
            return;
        }
        const prepared = prepareBurstActions(members);
        if (!prepared) {
            return;
        }
        if (prepared.actions.length === 0) {
            outcome = observeCommittedWitnesses(members, prepared.expected);
            return;
        }
        outcome = await executeMappedActions(members, prepared, (member) => isRecognizedOwner(member, state.latest));
    } catch (error) {
        outcome = undefined;
        notifyUser(error instanceof Error ? error.message : 'MIDI parameter gesture failed', 'error');
    } finally {
        burst.outcome = outcome;
        finishSettledBurst(burst, members, state);
    }
}

function seal(state: CoordinatorState, burst: Burst): void {
    if (state.bursts.get(burst.key) !== burst) {
        return;
    }
    state.bursts.delete(burst.key);
    clearTimeout(burst.timer);
    for (const member of burst.members.values()) {
        member.gesture.releaseTouch();
        for (const id of member.gesture.affectedParamIds) {
            state.pending.set(affectedKey(member.gesture, id), burst);
        }
    }
    state.tail = state.tail.then(() => settle(state, burst));
}

function capturePredecessors(state: CoordinatorState, member: Member, affected: Set<string>): void {
    const { burst } = member;
    for (const key of affected) {
        const predecessor = state.pending.get(key);
        if (
            predecessor &&
            !burst.predecessors.has(key) &&
            [...predecessor.members.values()].some(
                (candidate) =>
                    candidate.gesture.isProjectCurrent() &&
                    candidate.gesture.affectedParamIds.some((id) => affectedKey(candidate.gesture, id) === key)
            )
        ) {
            burst.predecessors.set(key, predecessor);
        }
        const earlier = burst.predecessors.get(key);
        if (earlier) {
            void earlier.done.then(() => refreshWitness(member));
        }
    }
}

function beginMember(state: CoordinatorState, burst: Burst, sample: Sample, key: string): Member | undefined {
    const gesture = state.begin(sample.deviceId, sample.paramId, burst.runtimeOwner);
    if (!gesture) {
        if (burst.members.size === 0) {
            state.bursts.delete(burst.key);
        }
        return undefined;
    }
    const affected = new Set(gesture.affectedParamIds.map((id) => affectedKey(gesture, id)));
    for (const other of state.bursts.values()) {
        if (
            other !== burst &&
            [...other.members.values()].some((candidate) =>
                candidate.gesture.affectedParamIds.some((id) => affected.has(affectedKey(candidate.gesture, id)))
            )
        ) {
            seal(state, other);
        }
    }
    const member: Member = { key, gesture, burst };
    burst.members.set(key, member);
    capturePredecessors(state, member, affected);
    return member;
}

function removeFailedMember(state: CoordinatorState, burst: Burst, member: Member): boolean {
    burst.members.delete(member.key);
    member.gesture.finish();
    for (const id of member.gesture.affectedParamIds) {
        const affected = affectedKey(member.gesture, id);
        if (state.latest.get(affected) === member) {
            state.latest.delete(affected);
        }
    }
    if (burst.members.size > 0) {
        return false;
    }
    clearTimeout(burst.timer);
    state.bursts.delete(burst.key);
    return true;
}

function earlierSiblingPreviews(member: Member): Map<string, number> | undefined {
    if (member.gesture.affectedParamIds.length <= 1) {
        return undefined;
    }
    let previews: Map<string, number> | undefined;
    for (const sibling of member.burst.members.values()) {
        if (sibling === member) {
            break;
        }
        if (
            sibling.gesture.target.trackId !== member.gesture.target.trackId ||
            sibling.gesture.target.deviceId !== member.gesture.target.deviceId
        ) {
            continue;
        }
        const id = sibling.gesture.target.paramId;
        if (!member.gesture.affectedParamIds.includes(id)) {
            continue;
        }
        const value = sibling.gesture.previewValue();
        if (value !== undefined) {
            if (!previews) {
                previews = new Map();
            }
            previews.set(id, value);
        }
    }
    return previews;
}

function receiveSample(state: CoordinatorState, sample: Sample): void {
    const burstKey = JSON.stringify([sample.channel, sample.cc]);
    const key = JSON.stringify([sample.deviceId, sample.paramId]);
    let burst = state.bursts.get(burstKey);
    if (burst && [...burst.members.values()].some((member) => !member.gesture.isProjectCurrent())) {
        seal(state, burst);
        burst = undefined;
    }
    if (!burst) {
        const { promise: done, resolve } = Promise.withResolvers<void>();
        burst = {
            key: burstKey,
            runtimeOwner: Symbol('MIDI parameter burst'),
            members: new Map(),
            predecessors: new Map(),
            done,
            resolve,
        };
        state.bursts.set(burstKey, burst);
    }
    const member = burst.members.get(key) ?? beginMember(state, burst, sample, key);
    if (!member) {
        return;
    }
    let accepted: number | undefined;
    try {
        accepted = member.gesture.sample(sample.value, earlierSiblingPreviews(member));
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'MIDI parameter preview failed', 'error');
    }
    if (accepted === undefined && removeFailedMember(state, burst, member)) {
        return;
    }
    if (accepted !== undefined) {
        for (const id of member.gesture.affectedParamIds) {
            state.latest.set(affectedKey(member.gesture, id), member);
        }
    }
    clearTimeout(burst.timer);
    const currentBurst = burst;
    burst.timer = setTimeout(() => seal(state, currentBurst), 250);
}

export function createMappedDeviceParameterCoordinator(begin: typeof beginMappedDeviceParameterGesture) {
    const state: CoordinatorState = {
        begin,
        bursts: new Map(),
        pending: new Map(),
        latest: new Map(),
        tail: Promise.resolve(),
    };
    return (sample: Sample): void => {
        receiveSample(state, sample);
    };
}
