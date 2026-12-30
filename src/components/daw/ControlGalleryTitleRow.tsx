import { useState, type ReactElement } from 'react';

import { DawTabStrip } from './DawTabStrip';

const TITLE_ITEMS = [
    { id: 'voice', label: 'Voice', lamp: { on: true, label: 'Modulated' } },
    { id: 'filter', label: 'Filter', lamp: { on: false, label: 'Modulated' } },
    { id: 'output', label: 'Output' },
];

/** The tab strip as it stands in a window's title row. */
export function TitleTabsDemo(): ReactElement {
    const [activeId, setActiveId] = useState('voice');
    return (
        <DawTabStrip
            label="title tabs"
            idPrefix="gallery-title-tab"
            items={TITLE_ITEMS}
            activeId={activeId}
            onChange={setActiveId}
            size="title"
        />
    );
}
