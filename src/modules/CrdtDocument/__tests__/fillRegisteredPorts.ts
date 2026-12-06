import { agentProjectInspectionPort } from '../useCases/agentProjectInspectionPort';
import { sessionUndoWitnessStampPort } from '../useCases/sessionUndoWitnessStampPort';

export const fillAgentProjectInspectionPort = (): void => {
    agentProjectInspectionPort.setProvider(() => ({
        audioGraphValid: true,
        projectInvariantsValid: true,
        targetFingerprints: {},
    }));
};

export const fillCrdtDocumentRegisteredPorts = (): void => {
    sessionUndoWitnessStampPort.setProvider(() => undefined);
    fillAgentProjectInspectionPort();
};
