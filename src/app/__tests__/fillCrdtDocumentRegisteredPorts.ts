import { agentProjectInspectionPort, sessionUndoWitnessStampPort } from '#/modules/CrdtDocument/useCases';

export const fillCrdtDocumentRegisteredPorts = (): void => {
    sessionUndoWitnessStampPort.setProvider(() => undefined);
    agentProjectInspectionPort.setProvider(() => ({
        audioGraphValid: true,
        projectInvariantsValid: true,
        targetFingerprints: {},
    }));
};
