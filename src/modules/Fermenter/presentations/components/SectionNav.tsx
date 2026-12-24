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

// In a window under 24rem the tabs tighten, so the first five stay in view.
const NARROW_TABS =
    '@max-[24rem]/device-window:text-[11px] @max-[24rem]/device-window:[&_[data-slot=tab-shape]]:px-[5px]';
// The gap between the tabs gives the width their 5px sides take.
const NARROW_TAB_ROW = '@max-[24rem]/device-window:gap-0';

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
        size="panel"
        tabClassName={NARROW_TABS}
        scrollerClassName={NARROW_TAB_ROW}
    />
);
