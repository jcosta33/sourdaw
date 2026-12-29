/**
 * The loopback provider is shared with the packaged-Electron proof, which starts
 * the same endpoint in-process; two copies of an admitted provider would let the
 * browser and desktop proofs drift onto different endpoints.
 */

export {
    createLoopbackAddTracksProposalToolCalls,
    startLoopbackOpenAiProvider,
    type LoopbackOpenAiProvider,
} from '../../scripts/loopbackOpenAiProvider.ts';
