import {
    offlineMidiEventProjectorState,
    type OfflineChannelBendProjector,
    type OfflineChordPitchProjectorFactory,
    type OfflineAutomationValueEvaluator,
    type OfflineClipControllerProjector,
    type OfflineMidiEventProjectorFactory,
    type OfflineMidiArticulationResolver,
    type OfflineMidiProbabilitySelector,
    type OfflineRegisteredParameterChaseProjector,
} from './offlineMidiEventProjectorState';

type SetOfflineMidiEventProjectorInput = {
    createProjector: OfflineMidiEventProjectorFactory;
    selectProbability: OfflineMidiProbabilitySelector;
    createChordPitchProjector: OfflineChordPitchProjectorFactory;
    evaluateAutomationValue: OfflineAutomationValueEvaluator;
    resolveArticulationId?: OfflineMidiArticulationResolver;
    projectClipControllers?: OfflineClipControllerProjector;
    projectChannelBend?: OfflineChannelBendProjector;
    projectChasedRegisteredParameters?: OfflineRegisteredParameterChaseProjector;
};

export function setOfflineMidiEventProjector({
    createProjector,
    selectProbability,
    createChordPitchProjector,
    evaluateAutomationValue,
    resolveArticulationId,
    projectClipControllers,
    projectChannelBend,
    projectChasedRegisteredParameters,
}: SetOfflineMidiEventProjectorInput): void {
    offlineMidiEventProjectorState.createProjector = createProjector;
    offlineMidiEventProjectorState.selectProbability = selectProbability;
    offlineMidiEventProjectorState.createChordPitchProjector = createChordPitchProjector;
    offlineMidiEventProjectorState.evaluateAutomationValue = evaluateAutomationValue;
    offlineMidiEventProjectorState.resolveArticulationId = resolveArticulationId ?? null;
    offlineMidiEventProjectorState.projectClipControllers = projectClipControllers ?? null;
    offlineMidiEventProjectorState.projectChannelBend = projectChannelBend ?? null;
    offlineMidiEventProjectorState.projectChasedRegisteredParameters = projectChasedRegisteredParameters ?? null;
}
