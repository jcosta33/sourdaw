import { ensureSendTargetLiveStrip, runtimeGraphTopology } from '#/modules/Arrangement/useCases';
import {
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { sendTargetStripProjection } from '#/modules/Routing/useCases';

/** Bind the live engine's graph validators and use-case device collaborators before any project loads. */
export function configureAudioEngineRuntime(): void {
    configureRuntimeGraphProjectRevisionValidator(
        (expectedProjectRevision) => captureProjectRevision() === expectedProjectRevision
    );
    configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
    sendTargetStripProjection.configure(ensureSendTargetLiveStrip);
    initEngineDeviceCollaborators();
}
