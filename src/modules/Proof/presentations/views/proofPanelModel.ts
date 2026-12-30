import { type ProofPatchEdit } from '../../models/ProofPatch';

export const MODULE_LABELS = ['EQ', 'Dynamics', 'Imager', 'Exciter', 'Limiter'] as const;
export const MODULE_COLORS = [
    'var(--color-accent-cyan)',
    'var(--color-accent-peach)',
    'var(--color-accent-mint)',
    'var(--color-accent-lavender)',
    'var(--color-state-danger)',
] as const;

export type ProofPatchChange = (edit: ProofPatchEdit) => void;

export const TRAILING_SECTIONS = ['Signal Chain', 'Metering'] as const;
export type ProofSection = 'Macros' | (typeof MODULE_LABELS)[number] | (typeof TRAILING_SECTIONS)[number];
