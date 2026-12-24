/**
 * Section navigation tabs for the center inspector.
 * Instead of showing all controls at once, the user picks which section to focus on.
 * This is the "selection drives detail" model from the UX spec.
 */
import { type ReactElement } from 'react';

import { DawTabStrip, type DawTabStripItem } from '#/components/daw/DawTabStrip';

export type FermenterSection = 'osc' | 'filter' | 'env' | 'mod' | 'fx' | 'layers' | 'flow' | 'scene' | 'spectrum';

const SECTIONS: readonly DawTabStripItem<FermenterSection>[] = [
    { id: 'osc', label: 'Oscillator' },
    { id: 'filter', label: 'Filter' },
    { id: 'env', label: 'Envelopes' },
    { id: 'mod', label: 'Modulation' },
    { id: 'fx', label: 'Effects' },
    { id: 'layers', label: 'Layers' },
    { id: 'flow', label: 'Signal Flow' },
    { id: 'scene', label: 'Scene Morph' },
    { id: 'spectrum', label: 'Spectrum' },
];

// Sizes by the editor's width. Under 24rem the tabs tighten so the first five stay in view; from 56rem
// they take the two-part layout's sizes, with a 26px shape centred in the 35px above the row's groove.
// Between the two the strip's own values apply.
const TAB_SIZES = [
    '@max-[24rem]/editor:mx-0 @max-[24rem]/editor:px-1 @max-[24rem]/editor:text-[11px]',
    '@min-[56rem]/editor:mx-0 @min-[56rem]/editor:my-[4.5px] @min-[56rem]/editor:h-[26px] @min-[56rem]/editor:text-[12.5px] @min-[56rem]/editor:leading-[1.3]',
].join(' ');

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
        tabClassName={TAB_SIZES}
    />
);
