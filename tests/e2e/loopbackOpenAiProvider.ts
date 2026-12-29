/**
 * Re-exports the shared loopback provider so every caller starts the same
 * in-process endpoint; separate copies of an admitted provider would let them
 * drift onto different endpoints.
 */

export {
    createLoopbackAddTracksProposalToolCalls,
    startLoopbackOpenAiProvider,
    type LoopbackOpenAiProvider,
} from '../../scripts/loopbackOpenAiProvider.ts';
