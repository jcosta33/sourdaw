import { type ProofPatchEdit } from '../../models/ProofPatch';

export const MODULE_LABELS = ['EQ', 'Dynamics', 'Imager', 'Exciter', 'Limiter'] as const;
export const MODULE_COLORS = [
    'var(--color-accent-cyan)',
    'var(--color-accent-peach)',
    'var(--color-accent-mint)',
    'var(--color-accent-lavender)',
    'var(--color-state-danger)',
] as const;

export const PROOF_SECTIONS = ['Chain', 'EQ', 'Dynamics', 'Imager', 'Exciter', 'Limiter', 'Metering'] as const;
export type ProofSection = (typeof PROOF_SECTIONS)[number];
export type ProofModuleSection = (typeof MODULE_LABELS)[number];
export const PROOF_MODULE_BYPASS_KEYS: Record<
    ProofModuleSection,
    'eqBypassed' | 'dynBypassed' | 'imgBypassed' | 'excBypassed' | 'limBypassed'
> = {
    EQ: 'eqBypassed',
    Dynamics: 'dynBypassed',
    Imager: 'imgBypassed',
    Exciter: 'excBypassed',
    Limiter: 'limBypassed',
};

export type ProofPatchChange = (edit: ProofPatchEdit) => void;
