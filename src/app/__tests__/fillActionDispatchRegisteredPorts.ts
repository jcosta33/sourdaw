import { fillCommandRegisteredPorts } from './fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from './fillCrdtDocumentRegisteredPorts';
import { fillTransportRegisteredPorts } from './fillTransportRegisteredPorts';

/** Fills every registered port an action dispatch reads, using production's mutation authority (through fillCommandProjectRevisionPort), so a new converted port is added here once. */
export const fillActionDispatchRegisteredPorts = (): void => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    fillTransportRegisteredPorts();
};
