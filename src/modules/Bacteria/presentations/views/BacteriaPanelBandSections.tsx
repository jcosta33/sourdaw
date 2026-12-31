import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';

import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BandModuleControls } from './BacteriaPanelBandModuleSections';
import { BChip, EFFECT_MODULES, SectionHeader } from './BacteriaPanelParts';

type BandsSectionProps = { panel: BacteriaPanelModel };

const BandsModulePicker = ({ panel }: BandsSectionProps): ReactElement => (
    <Stack gap={3} className="bacteria-window p-3">
        <SectionHeader
            eyebrow="Modules"
            title="Pick the mutation"
            description="Stay on one band and swap the active organism without losing the overall context."
            detail={`Band ${panel.state.activeBand + 1}`}
        />
        <Row wrap gap={1} className="gap-1.5">
            {EFFECT_MODULES.map((module) => (
                <BChip
                    key={module.id}
                    active={module.id === panel.state.activeModule}
                    onClick={() => panel.setActiveModule(module.id)}
                >
                    {module.label}
                </BChip>
            ))}
        </Row>
    </Stack>
);

export const BandsDeck = ({ panel }: BandsSectionProps): ReactElement => {
    const { patch } = panel.state;
    const band = patch.bands[panel.state.activeBand] ?? patch.bands[0];
    return (
        <Stack gap={2} className="gap-2.5 p-2.5">
            <BandsModulePicker panel={panel} />
            {band ? <BandModuleControls panel={panel} band={band} /> : null}
        </Stack>
    );
};
