import { getMeterChangeBarRejection } from './getMeterChangeBarRejection';

type PlannedCall = { name: string; arguments: Record<string, unknown> };

/** Grounding answers a call's created-device ordering refusal first, then a bar stated after an earlier meter change. */
export function getCallOrderingRejection(
    createdDeviceOrderingRejection: string | null,
    calls: readonly PlannedCall[],
    index: number
): string | null {
    return createdDeviceOrderingRejection ?? getMeterChangeBarRejection(calls, index);
}
