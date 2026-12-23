/**
 * Section navigation tabs for the center inspector.
 * Instead of showing all controls at once, the user picks which section to focus on.
 * This is the "selection drives detail" model from the UX spec.
 */
import { type ReactElement } from 'react';

import { DawTabStrip, type DawTabStripItem } from '#/components/daw/DawTabStrip';

export type FermenterSection = 'osc' | 'filter' | 'env' | 'mod' | 'fx' | 'layers' | 'flow' | 'scene' | 'spectrum';

const SECTIONS: readonly DawTabStripItem<FermenterSection>[] = [
    {
        id: 'osc',
        label: 'Oscillator',
        activeClassName: '[--key-light:var(--color-accent-lavender)] text-key-label hover:text-key-label',
    },
    {
        id: 'filter',
        label: 'Filter',
        activeClassName: '[--key-light:var(--color-accent-cyan)] text-key-label hover:text-key-label',
    },
    {
        id: 'env',
        label: 'Envelopes',
        activeClassName: '[--key-light:var(--color-accent-mint)] text-key-label hover:text-key-label',
    },
    {
        id: 'mod',
        label: 'Modulation',
        activeClassName: '[--key-light:var(--color-accent-peach)] text-key-label hover:text-key-label',
    },
    {
        id: 'fx',
        label: 'Effects',
        activeClassName: '[--key-light:var(--color-accent-lavender)] text-key-label hover:text-key-label',
    },
    {
        id: 'layers',
        label: 'Layers',
        activeClassName: '[--key-light:var(--color-accent-mint)] text-key-label hover:text-key-label',
    },
    {
        id: 'flow',
        label: 'Signal Flow',
        activeClassName: '[--key-light:var(--color-accent-cyan)] text-key-label hover:text-key-label',
    },
    {
        id: 'scene',
        label: 'Scene Morph',
        activeClassName: '[--key-light:var(--color-accent-lavender)] text-key-label hover:text-key-label',
    },
    {
        id: 'spectrum',
        label: 'Spectrum',
        activeClassName: '[--key-light:var(--color-accent-peach)] text-key-label hover:text-key-label',
    },
];

type SectionNavProps = {
    active: FermenterSection;
    onChange: (section: FermenterSection) => void;
    idPrefix: string;
    panelId: string;
};

export const SectionNav = ({ active, onChange, idPrefix, panelId }: SectionNavProps): ReactElement => (
    <DawTabStrip
        label="Fermenter sections"
        idPrefix={idPrefix}
        panelId={panelId}
        items={SECTIONS}
        activeId={active}
        onChange={onChange}
        variant="inlay"
        className="max-w-full"
        scrollerClassName="pr-1"
        tabClassName="h-6 px-1 py-0.5 text-[length:var(--text-metadata)] font-medium text-muted-foreground hover:text-foreground"
    />
);
