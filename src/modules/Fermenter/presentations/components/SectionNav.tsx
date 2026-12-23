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
        activeClassName: 'bg-[var(--color-accent-lavender)] text-white hover:text-white',
    },
    { id: 'filter', label: 'Filter', activeClassName: 'bg-[var(--color-accent-cyan)] text-white hover:text-white' },
    { id: 'env', label: 'Envelopes', activeClassName: 'bg-[var(--color-accent-mint)] text-white hover:text-white' },
    { id: 'mod', label: 'Modulation', activeClassName: 'bg-[var(--color-accent-peach)] text-white hover:text-white' },
    { id: 'fx', label: 'Effects', activeClassName: 'bg-[var(--color-accent-lavender)] text-white hover:text-white' },
    { id: 'layers', label: 'Layers', activeClassName: 'bg-[var(--color-accent-mint)] text-white hover:text-white' },
    { id: 'flow', label: 'Signal Flow', activeClassName: 'bg-[var(--color-accent-cyan)] text-white hover:text-white' },
    {
        id: 'scene',
        label: 'Scene Morph',
        activeClassName: 'bg-[var(--color-accent-lavender)] text-white hover:text-white',
    },
    {
        id: 'spectrum',
        label: 'Spectrum',
        activeClassName: 'bg-[var(--color-accent-peach)] text-white hover:text-white',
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
        className="max-w-full"
        scrollerClassName="pr-1"
        tabClassName="h-6 rounded px-1 py-0.5 text-[length:var(--text-metadata)] font-medium text-muted-foreground hover:text-foreground"
    />
);
