import { type ModulatorKind } from '../../models/Modulator';

type OfferedModulatorKind = Extract<ModulatorKind, 'lfo' | 'step'>;

export const OFFERED_MODULATOR_KINDS = [
    { kind: 'lfo', label: 'LFO' },
    { kind: 'step', label: 'Step' },
] as const satisfies readonly { kind: OfferedModulatorKind; label: string }[];
