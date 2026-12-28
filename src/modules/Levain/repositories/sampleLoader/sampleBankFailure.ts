import { SharedBankOwnerEndedError } from './sharedBankOwnerEnded';

/** The worklet's refusal of a load; `ownerEnded` marks a follower failed only because the load it waited on ended. */
export function sampleBankFailure(message: Record<string, unknown>): Error {
    const detail = typeof message.message === 'string' ? `: ${message.message}` : '';
    const text = `Levain sample-bank load failed${detail}`;
    return message.ownerEnded === true ? new SharedBankOwnerEndedError(text) : new Error(text);
}
