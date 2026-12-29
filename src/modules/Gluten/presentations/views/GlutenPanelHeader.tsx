import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { Row } from '#/components/layout';

import { SECTIONS } from './glutenPanelModel';

import type { GlutenPanelModel } from './useGlutenPanel';

export function GlutenPanelHeader({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, section, sectionId, selectSection } = panel;

    return (
        <Row as="header" wrap justify="between" gap={2} className="border-b border-border-soft px-3 py-2">
            <output
                className="min-w-0 wrap-anywhere text-dense font-semibold text-foreground"
                aria-label="Current preset"
            >
                {patch.name}
            </output>
            <Row
                role="group"
                aria-label="Gluten editor sections"
                wrap
                gap={1}
                className="flex-auto basis-56 @[30rem]:justify-end"
            >
                {SECTIONS.map((name) => (
                    <DawPluginChip
                        key={name}
                        tone="lavender"
                        caps={false}
                        active={section === name}
                        aria-controls={sectionId}
                        onClick={() => selectSection(name)}
                    >
                        {name}
                    </DawPluginChip>
                ))}
            </Row>
        </Row>
    );
}
