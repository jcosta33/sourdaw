import { type OfflineRegisteredParameterChaseProjector } from '../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { setOfflineMidiEventProjector } from '../repositories/offlineScheduler/setOfflineMidiEventProjector';

import { offlineRenderCapturePorts } from './offlineRender/offlineRenderCapturePorts';
import { registeredParameterChase } from './registeredParameterChase';

type ConfigureOfflineMidiEventProjectionInput = Omit<
    Parameters<typeof setOfflineMidiEventProjector>[0],
    'createProjector' | 'createChordPitchProjector'
> & {
    createProjector: NonNullable<typeof offlineRenderCapturePorts.createMidiProjector>;
    createChordPitchProjector: NonNullable<typeof offlineRenderCapturePorts.createChordProjector>;
    createAutomationValueEvaluator?: NonNullable<typeof offlineRenderCapturePorts.createAutomationEvaluator>;
    projectChasedRegisteredParameters: OfflineRegisteredParameterChaseProjector;
};

export function configureOfflineMidiEventProjection({
    createAutomationValueEvaluator,
    createProjector,
    selectProbability,
    createChordPitchProjector,
    evaluateAutomationValue,
    resolveArticulationId,
    projectClipControllers,
    projectChannelBend,
    projectChasedRegisteredParameters,
}: ConfigureOfflineMidiEventProjectionInput): void {
    offlineRenderCapturePorts.createMidiProjector = createProjector;
    offlineRenderCapturePorts.createChordProjector = createChordPitchProjector;
    offlineRenderCapturePorts.createAutomationEvaluator = createAutomationValueEvaluator ?? null;
    registeredParameterChase.fill(projectChasedRegisteredParameters);
    setOfflineMidiEventProjector({
        createProjector,
        selectProbability,
        createChordPitchProjector,
        evaluateAutomationValue,
        resolveArticulationId,
        projectClipControllers,
        projectChannelBend,
    });
}
