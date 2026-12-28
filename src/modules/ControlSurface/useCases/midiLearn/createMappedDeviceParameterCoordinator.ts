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

export function createMappedDeviceParameterCoordinator(begin: typeof beginMappedDeviceParameterGesture) {
    const bursts = new Map<string, Burst>();
    const pending = new Map<string, Burst>();
    const latest = new Map<string, Member>();
    let tail: Promise<void> = Promise.resolve();

    function affectedKey(gesture: Gesture, paramId: string): string {
        return JSON.stringify([gesture.target.trackId, gesture.target.deviceId, paramId]);
    }

    function refreshWitness(member: Member): boolean {
        const receipt: Receipt = new Map();
        for (const id of member.gesture.affectedParamIds) {
            const predecessor = member.burst.predecessors.get(affectedKey(member.gesture, id));
            const witness = predecessor?.outcome?.get(affectedKey(member.gesture, id));
            if (witness) receipt.set(id, witness);
        }
        if (receipt.size === 0) return member.gesture.matches(member.gesture.expectedWitness());
        return member.gesture.rebaseWithReceipt(receipt);
    }

    function isRecognizedOwner(member: Member): boolean {
        const key = affectedKey(member.gesture, member.gesture.target.paramId);
        const current = latest.get(key);
        if (!current || !current.gesture.ownsRuntime(member.gesture.target.paramId)) return false;
        let ancestor: Burst | undefined = current.burst;
        while (ancestor && ancestor !== member.burst) ancestor = ancestor.predecessors.get(key);
        return ancestor === member.burst;
    }

    async function settle(burst: Burst): Promise<void> {
        const members = [...burst.members.values()];
        const results = new Map<string, NonNullable<Witness>>();
        let receipt = false;
        try {
            for (const member of members) {
                for (const id of member.gesture.affectedParamIds) {
                    const predecessor = burst.predecessors.get(affectedKey(member.gesture, id));
                    if (predecessor && !predecessor.outcome) return;
                }
                if (!refreshWitness(member) || !isRecognizedOwner(member)) return;
            }
            const actions: AppAction[] = [];
            const authorities = new Map<
                string,
                Extract<ReturnType<Gesture['plan']>, { kind: 'action' }>['deviceParameterRuntimeAuthority']
            >();
            for (const member of members) {
                const planned = member.gesture.plan(actions);
                if (planned.kind === 'unavailable') return;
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
                    if (!planned) return;
                    values.set(id, planned);
                }
                expected.set(member, values);
            }
            const observe = () => {
                for (const member of members) {
                    for (const id of member.gesture.affectedParamIds) {
                        const witness = member.gesture.readAffectedWitness(id);
                        const planned = expected.get(member)?.get(id);
                        if (
                            !witness ||
                            !planned ||
                            witness.present !== planned.present ||
                            !Object.is(witness.value, planned.value)
                        )
                            return;
                        results.set(affectedKey(member.gesture, id), witness);
                    }
                }
                receipt = true;
            };
            const authorizeFirstHandler = () =>
                members.every(
                    (member) => member.gesture.matches(member.gesture.expectedWitness()) && isRecognizedOwner(member)
                )
                    ? null
                    : 'MIDI parameter target changed before the gesture could be applied';
            if (actions.length === 0) {
                observe();
            } else if (actions.length === 1) {
                const action = actions[0];
                if (!action) return;
                await executeUserAppAction(action, {
                    shouldExecute: () => members.every((member) => member.gesture.isProjectCurrent()),
                    authorizeFirstHandler,
                    deviceParameterRuntimeAuthority:
                        action.type === 'setDeviceParameter'
                            ? authorities.get(JSON.stringify([action.payload.deviceId, action.payload.paramId]))
                            : undefined,
                    onCommitted: observe,
                });
            } else {
                await executeUserAppActionBatch(actions, {
                    shouldExecute: () => members.every((member) => member.gesture.isProjectCurrent()),
                    authorizeFirstHandler,
                    deviceParameterRuntimeAuthority: (action) =>
                        action.type === 'setDeviceParameter'
                            ? authorities.get(JSON.stringify([action.payload.deviceId, action.payload.paramId]))
                            : undefined,
                    onCommitted: (committed) => {
                        if (
                            committed.length === actions.length &&
                            committed.every((action, index) => action === actions[index])
                        )
                            observe();
                    },
                });
            }
            if (!receipt) results.clear();
        } catch (error) {
            receipt = false;
            results.clear();
            notifyUser(error instanceof Error ? error.message : 'MIDI parameter gesture failed', 'error');
        } finally {
            burst.outcome = receipt ? results : undefined;
            for (const member of members) {
                try {
                    member.gesture.finish();
                } catch (error) {
                    notifyUser(error instanceof Error ? error.message : 'MIDI parameter cleanup failed', 'error');
                }
                for (const id of member.gesture.affectedParamIds) {
                    const key = affectedKey(member.gesture, id);
                    if (pending.get(key) === burst) pending.delete(key);
                    if (latest.get(key) === member) latest.delete(key);
                }
            }
            burst.resolve();
        }
    }

    function seal(burst: Burst): void {
        if (bursts.get(burst.key) !== burst) return;
        bursts.delete(burst.key);
        clearTimeout(burst.timer);
        for (const member of burst.members.values()) {
            member.gesture.releaseTouch();
            for (const id of member.gesture.affectedParamIds) {
                pending.set(affectedKey(member.gesture, id), burst);
            }
        }
        tail = tail.then(() => settle(burst));
    }

    return (channel: number, cc: number, deviceId: string, paramId: string, value: number): void => {
        const burstKey = JSON.stringify([channel, cc]);
        const key = JSON.stringify([deviceId, paramId]);
        let burst = bursts.get(burstKey);
        if (burst && [...burst.members.values()].some((member) => !member.gesture.isProjectCurrent())) {
            seal(burst);
            burst = undefined;
        }
        if (!burst) {
            let resolve!: () => void;
            const done = new Promise<void>((finish) => {
                resolve = finish;
            });
            burst = {
                key: burstKey,
                runtimeOwner: Symbol('MIDI parameter burst'),
                members: new Map(),
                predecessors: new Map(),
                done,
                resolve,
            };
            bursts.set(burstKey, burst);
        }
        let member = burst.members.get(key);
        if (!member) {
            const gesture = begin(deviceId, paramId, burst.runtimeOwner);
            if (!gesture) {
                if (burst.members.size === 0) bursts.delete(burstKey);
                return;
            }
            const affected = new Set(gesture.affectedParamIds.map((id) => affectedKey(gesture, id)));
            for (const other of bursts.values()) {
                if (
                    other !== burst &&
                    [...other.members.values()].some((candidate) =>
                        candidate.gesture.affectedParamIds.some((id) =>
                            affected.has(affectedKey(candidate.gesture, id))
                        )
                    )
                )
                    seal(other);
            }
            const createdMember: Member = { key, gesture, burst };
            member = createdMember;
            burst.members.set(key, createdMember);
            for (const key of affected) {
                const predecessor = pending.get(key);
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
                if (earlier) void earlier.done.then(() => refreshWitness(createdMember));
            }
        }
        let accepted: number | undefined;
        try {
            accepted = member.gesture.sample(value);
        } catch (error) {
            notifyUser(error instanceof Error ? error.message : 'MIDI parameter preview failed', 'error');
        }
        if (accepted === undefined) {
            burst.members.delete(key);
            member.gesture.finish();
            for (const id of member.gesture.affectedParamIds) {
                const affected = affectedKey(member.gesture, id);
                if (latest.get(affected) === member) latest.delete(affected);
            }
            if (burst.members.size === 0) {
                clearTimeout(burst.timer);
                bursts.delete(burstKey);
                return;
            }
        }
        if (accepted !== undefined) {
            for (const id of member.gesture.affectedParamIds) {
                latest.set(affectedKey(member.gesture, id), member);
            }
        }
        clearTimeout(burst.timer);
        const currentBurst = burst;
        burst.timer = setTimeout(() => seal(currentBurst), 250);
    };
}
