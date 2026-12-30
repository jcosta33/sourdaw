import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';

import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BandModuleControls } from './BacteriaPanelBandModuleSections';
import { BChip, EFFECT_MODULES, K, SectionHeader } from './BacteriaPanelParts';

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

const BandsQuickModulation = ({ panel }: BandsSectionProps): ReactElement => {
    const { patch } = panel.state;
    return (
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Quick modulation"
                title="Fast movers"
                description="Enough motion control to shape the active mutation without going full bench mode."
            />
            <Row align="stretch" wrap gap={4}>
                <K
                    v={patch.lfo1Rate}
                    k="lfo1Rate"
                    label="LFO 1"
                    min={0.01}
                    max={40}
                    step={0.01}
                    def={2}
                    unit="Hz"
                    onGlobalChange={panel.setGlobalParam}
                />
                <K
                    v={patch.lfo1Amount}
                    k="lfo1Amount"
                    label="LFO Amt"
                    min={0}
                    max={1}
                    step={0.01}
                    def={0.5}
                    onGlobalChange={panel.setGlobalParam}
                />
                <K
                    v={patch.envFollowerAttack}
                    k="envFollowerAttack"
                    label="Env Atk"
                    min={0.1}
                    max={100}
                    step={0.1}
                    def={5}
                    unit="ms"
                    onGlobalChange={panel.setGlobalParam}
                />
                <K
                    v={patch.envFollowerRelease}
                    k="envFollowerRelease"
                    label="Env Rel"
                    min={1}
                    max={2000}
                    step={1}
                    def={200}
                    unit="ms"
                    onGlobalChange={panel.setGlobalParam}
                />
            </Row>
        </Stack>
    );
};

export const BandsDeck = ({ panel }: BandsSectionProps): ReactElement => {
    const { patch } = panel.state;
    const band = patch.bands[panel.state.activeBand] ?? patch.bands[0];
    return (
        <Stack gap={2} className="gap-2.5 p-2.5">
            <BandsModulePicker panel={panel} />
            {band ? <BandModuleControls panel={panel} band={band} /> : null}
            <BandsQuickModulation panel={panel} />
        </Stack>
    );
};
