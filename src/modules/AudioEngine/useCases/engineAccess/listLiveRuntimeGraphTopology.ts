import { inject } from '#/infra/di/inject';

import { AudioEngineToken } from './audioEngineToken';

/** Read-only snapshot of live Web Audio strip and routing edges for selective reconciliation. */
export const listLiveRuntimeGraphTopology = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function listLiveRuntimeGraphTopology() {
            return {
                trackStripIds: audioEngine.listLiveTrackStripIds?.() ?? [],
                busStripIds: audioEngine.listLiveBusStripIds?.() ?? [],
                sendEdges: audioEngine.listLiveSendEdges?.() ?? [],
                sidechainEdges: audioEngine.listLiveSidechainEdges?.() ?? [],
                getToasterPadBinding: (trackId: string) => audioEngine.getToasterPadBinding?.(trackId),
            };
        }
);
