import { inspectedProcessLeft } from './resourceGuardDarwinFileProof.ts';

export type LsofRefusal = { pid: number; detail: string };

export function classifyLsofRefusals(
    refusals: LsofRefusal[],
    uid: number,
    deadline: number
): { liveOrUnknown?: LsofRefusal; departed?: LsofRefusal } {
    let liveOrUnknown: LsofRefusal | undefined;
    let departed: LsofRefusal | undefined;
    for (const refusal of refusals) {
        if (inspectedProcessLeft(refusal.pid, uid, deadline)) {
            departed ??= refusal;
        } else {
            liveOrUnknown ??= refusal;
        }
    }
    return { liveOrUnknown, departed };
}
