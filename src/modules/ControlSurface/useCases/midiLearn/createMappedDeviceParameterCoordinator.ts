import { type beginMappedDeviceParameterGesture } from '#/modules/Arrangement/useCases';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

type Gesture = NonNullable<ReturnType<typeof beginMappedDeviceParameterGesture>>;
type Witness = ReturnType<Gesture['readWitness']>;
type Member = {
    key: string;
    gesture: Gesture;
    predecessor?: Member;
    done: Promise<Witness>;
    resolve: (witness: Witness) => void;
};
type Burst = {
    key: string;
    runtimeOwner: symbol;
    members: Map<string, Member>;
    timer?: ReturnType<typeof setTimeout>;
};

export function createMappedDeviceParameterCoordinator(begin: typeof beginMappedDeviceParameterGesture) {
    const bursts = new Map<string, Burst>();
    const pending = new Map<string, Member>();
    const latest = new Map<string, Member>();
    let tail: Promise<void> = Promise.resolve();

    function isRecognizedOwner(member: Member): boolean {
        const current = latest.get(member.key);
        if (!current || !current.gesture.ownsRuntime()) return false;
        let ancestor: Member | undefined = current;
        while (ancestor && ancestor !== member) ancestor = ancestor.predecessor;
        return ancestor === member;
    }

    async function settle(burst: Burst): Promise<void> {
        const members = [...burst.members.values()];
        const results = new Map<Member, Witness>();
        try {
            for (const member of members) {
                if (member.predecessor) {
                    const next = await member.predecessor.done;
                    if (!next || !member.gesture.rebase(member.gesture.expectedWitness(), next)) return;
                }
                if (!member.gesture.matches(member.gesture.expectedWitness()) || !isRecognizedOwner(member)) return;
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
            const expected = new Map<Member, NonNullable<ReturnType<Gesture['plannedValue']>>>();
            for (const member of members) {
                const planned = member.gesture.plannedValue(actions);
                if (!planned) return;
                expected.set(member, planned);
            }
            let receipt = actions.length === 0;
            const observe = () => {
                for (const member of members) {
                    const witness = member.gesture.readWitness();
                    const planned = expected.get(member);
                    if (
                        !witness ||
                        !planned ||
                        witness.present !== planned.present ||
                        !Object.is(witness.value, planned.value)
                    )
                        return;
                    results.set(member, witness);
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
            if (!receipt || results.size !== members.length) results.clear();
        } catch (error) {
            results.clear();
            notifyUser(error instanceof Error ? error.message : 'MIDI parameter gesture failed', 'error');
        } finally {
            for (const member of members) {
                member.resolve(results.get(member));
                try {
                    member.gesture.finish();
                } catch (error) {
                    notifyUser(error instanceof Error ? error.message : 'MIDI parameter cleanup failed', 'error');
                }
                if (pending.get(member.key) === member) pending.delete(member.key);
                if (latest.get(member.key) === member) latest.delete(member.key);
            }
        }
    }

    function seal(burst: Burst): void {
        if (bursts.get(burst.key) !== burst) return;
        bursts.delete(burst.key);
        clearTimeout(burst.timer);
        for (const member of burst.members.values()) {
            member.gesture.releaseTouch();
            pending.set(member.key, member);
        }
        tail = tail.then(() => settle(burst));
    }

    return (channel: number, cc: number, deviceId: string, paramId: string, value: number): void => {
        const burstKey = JSON.stringify([channel, cc]);
        const key = JSON.stringify([deviceId, paramId]);
        for (const other of bursts.values()) {
            if (other.key !== burstKey && other.members.has(key)) seal(other);
        }
        let burst = bursts.get(burstKey);
        if (burst && [...burst.members.values()].some((member) => !member.gesture.isProjectCurrent())) {
            seal(burst);
            burst = undefined;
        }
        if (!burst) {
            burst = { key: burstKey, runtimeOwner: Symbol('MIDI parameter burst'), members: new Map() };
            bursts.set(burstKey, burst);
        }
        let member = burst.members.get(key);
        if (!member) {
            const gesture = begin(deviceId, paramId, burst.runtimeOwner);
            if (!gesture) {
                if (burst.members.size === 0) bursts.delete(burstKey);
                return;
            }
            let resolve!: (witness: Witness) => void;
            const done = new Promise<Witness>((finish) => {
                resolve = finish;
            });
            const pendingMember = pending.get(key);
            const predecessor = pendingMember?.gesture.isProjectCurrent() ? pendingMember : undefined;
            member = { key, gesture, predecessor, done, resolve };
            burst.members.set(key, member);
            latest.set(key, member);
            if (member.predecessor) {
                const initial = gesture.expectedWitness();
                void member.predecessor.done.then((next) => {
                    if (next) gesture.rebase(initial, next);
                });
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
            member.resolve(undefined);
            member.gesture.finish();
            if (latest.get(key) === member) latest.delete(key);
            if (burst.members.size === 0) {
                clearTimeout(burst.timer);
                bursts.delete(burstKey);
                return;
            }
        }
        clearTimeout(burst.timer);
        const currentBurst = burst;
        burst.timer = setTimeout(() => seal(currentBurst), 250);
    };
}
