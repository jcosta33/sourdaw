import { sessionUndoWitnessStampPort } from '#/modules/CrdtDocument/useCases';

export const fillCrdtDocumentRegisteredPorts = (): void => {
    sessionUndoWitnessStampPort.setProvider(() => undefined);
};
