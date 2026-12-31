import { type ReactElement, type ReactNode } from 'react';

import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';

import { stepBacteriaFactoryPreset } from '../../useCases/stepBacteriaFactoryPreset';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BacteriaInputGainKnob } from './BacteriaInputGainKnob';
import { BacteriaMixKnob } from './BacteriaMixKnob';
import { BandsDeck } from './BacteriaPanelBandSections';
import { MorphDeck, MorphHero } from './BacteriaPanelMorphSections';
import { BChip, BandMeters, K, MetricCell, formatValue } from './BacteriaPanelParts';
import {
    ModDeck,
    ModulationDockSection,
    RouteDeck,
    SplitBandCards,
    SplitCrossoverControls,
} from './BacteriaPanelStageSections';
import { BacteriaPresetMenu } from './BacteriaPresetMenu';
import { BacteriaSignalPath } from './BacteriaSignalPathSection';

const SECTIONS = ['Signal', 'Motion', 'Shapes'] as const;
export type BacteriaSection = (typeof SECTIONS)[number];

type BacteriaPanelSectionProps = { panel: BacteriaPanelModel };

type BacteriaHeaderProps = BacteriaPanelSectionProps & {
    section: BacteriaSection;
    tabsId: string;
    panelId: string;
    onSelectSection: (next: BacteriaSection) => void;
};

export const BacteriaHeader = ({
    panel,
    section,
    tabsId,
    panelId,
    onSelectSection,
}: BacteriaHeaderProps): ReactElement => {
    const { deviceId } = panel;
    const { patch } = panel.state;
    return (
        <DevicePanelHeaderSlots
            preset={
                <>
                    {/* The slot takes no label of its own, so the group around its name and step keys does. */}
                    <div role="group" aria-label="Preset" className="flex">
                        <DevicePresetSlot
                            name={patch.name}
                            previousLabel="Previous preset"
                            nextLabel="Next preset"
                            onPrevious={() => {
                                void stepBacteriaFactoryPreset(deviceId, -1);
                            }}
                            onNext={() => {
                                void stepBacteriaFactoryPreset(deviceId, 1);
                            }}
                        />
                    </div>
                    <BacteriaPresetMenu deviceId={deviceId} presetName={patch.name} />
                </>
            }
            actions={
                <>
                    <Button
                        type="button"
                        size="panel"
                        className="mr-2.5"
                        aria-pressed={Boolean(patch.bypass)}
                        onClick={() => panel.choose({ key: 'bypass', value: !patch.bypass })}
                    >
                        Bypass
                    </Button>
                    <DawTabStrip
                        size="regular"
                        label="Bacteria sections"
                        idPrefix={tabsId}
                        items={SECTIONS.map((name) => ({ id: name, label: name }))}
                        activeId={section}
                        onChange={onSelectSection}
                        panelId={panelId}
                    />
                </>
            }
        />
    );
};

const BandTabs = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <Row wrap gap={1}>
        {Array.from({ length: panel.state.patch.bandCount }, (_, index) => (
            <BChip
                key={index}
                choice
                active={panel.state.activeBand === index}
                onClick={() => panel.setActiveBand(index)}
            >
                Band {index + 1}
            </BChip>
        ))}
        <DawPluginLed tone="mint">{panel.moduleMeta.label}</DawPluginLed>
    </Row>
);

const GainRow = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <Stack gap={1} className="bacteria-window min-h-0 p-2">
        <Grid gap={3} className="grid-cols-3 justify-items-center">
            <BacteriaInputGainKnob
                key={panel.deviceId}
                deviceId={panel.deviceId}
                committedValue={panel.state.patch.inputGain}
            />
            <K
                v={panel.state.patch.outputGain}
                k="outputGain"
                label="Output"
                min={GAIN_TRIM_DB.min}
                max={GAIN_TRIM_DB.max}
                step={0.5}
                def={0}
                unit="dB"
                onGlobalChange={panel.setGlobalParam}
            />
            <BacteriaMixKnob
                key={`${panel.deviceId}:mix`}
                deviceId={panel.deviceId}
                committedValue={panel.state.patch.mix}
            />
        </Grid>
    </Stack>
);

const Metrics = ({ panel }: BacteriaPanelSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Grid gap={2.5} className="grid-cols-[repeat(auto-fit,minmax(min(100%,6rem),1fr))]">
            <MetricCell label="Input" value={formatValue(state.inputDb, 'dB')} />
            <MetricCell label="Output" value={formatValue(state.outputDb, 'dB')} />
            <MetricCell label="Latency" value={state.latency > 0 ? `${state.latency} smp` : '0 smp'} />
            <MetricCell label="Active band" value={`B${state.activeBand + 1}`} />
        </Grid>
    );
};

const Card = ({ children }: { children: ReactNode }): ReactElement => (
    <section className="bacteria-window min-w-0">{children}</section>
);

/** Two cards side by side in a wide window, stacked in a narrow one. */
const CardPair = ({ first, second }: { first: ReactNode; second: ReactNode }): ReactElement => (
    <Grid gap={2.5} className="@[52rem]/bacteria-controls:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
        <section className="@container/morph bacteria-window min-w-0">{first}</section>
        <Card>{second}</Card>
    </Grid>
);

export const BacteriaSignalSection = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <>
        {/* The chips stand over the path, whose narrow form shows only the band they choose. */}
        <BandTabs panel={panel} />
        <BacteriaSignalPath panel={panel} />
        <GainRow panel={panel} />
        <Card>
            <BandsDeck panel={panel} />
        </Card>
        <CardPair
            first={<SplitBandCards panel={panel} />}
            second={
                <Stack className="p-2.5">
                    <SplitCrossoverControls panel={panel} />
                </Stack>
            }
        />
        <Card>
            <RouteDeck panel={panel} />
        </Card>
        <Metrics panel={panel} />
        <BandMeters state={panel.state} />
    </>
);

export const BacteriaMotionSection = ({ panel }: BacteriaPanelSectionProps): ReactElement => (
    <>
        <CardPair first={<MorphHero panel={panel} />} second={<MorphDeck panel={panel} />} />
        <Card>
            <ModDeck panel={panel} />
        </Card>
        <ModulationDockSection panel={panel} />
    </>
);
