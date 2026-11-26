import { sessionUndoWitnessStampPort } from '../useCases/sessionUndoWitnessStampPort';

export const fillCrdtDocumentRegisteredPorts = (): void => {
    sessionUndoWitnessStampPort.setProvider(() => undefined);
};
