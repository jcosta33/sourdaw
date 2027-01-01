import { type Modulator, type ModulatorKind, type ModulatorMapping } from '../../models/Modulator';
import { type ModulationDestination } from '../../useCases/modulation/describeModulationDestination';

export const KIND_LABELS: Record<ModulatorKind, string> = {
    lfo: 'LFO',
    envelope: 'Envelope',
    step: 'Step',
};

export type DestinationLabel = ModulationDestination;

export type MappingTableRow = {
    modulator: Modulator;
    mapping: ModulatorMapping;
    destination: DestinationLabel | null;
};
