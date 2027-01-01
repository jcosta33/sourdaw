import { nativeTimelineMaterialLeases } from '../../repositories/nativeGraph/nativeTimelineMaterialLeases';

import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { type StartNativeLiveGraphSessionInput } from './nativeSessionStartTypes';

export function wrapCountInStartRequest(input: {
    request: StartNativeLiveGraphSessionInput;
    startEpoch: number;
    materialOwner: ReturnType<typeof nativeTimelineMaterialLeases.captureOwner>;
}): StartNativeLiveGraphSessionInput {
    const { request, startEpoch, materialOwner } = input;
    const countIn = request.transport.kind === 'held' ? request.transport.countIn : undefined;
    if (request.transport.kind !== 'held' || !countIn) {
        return request;
    }
    return {
        ...request,
        transport: {
            ...request.transport,
            countIn: {
                ...countIn,
                stillOwnsRequest: () =>
                    nativeLiveGraphSession.rearmEpoch === startEpoch &&
                    materialOwner === nativeTimelineMaterialLeases.captureOwner() &&
                    countIn.stillOwnsRequest(),
            },
        },
    };
}
