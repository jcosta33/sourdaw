import { type ReactElement, type ReactNode } from 'react';

import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Grid } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { stepBacteriaFactoryPreset } from '../../useCases/stepBacteriaFactoryPreset';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BacteriaBandMoves, BacteriaBandRouting } from './BacteriaBandMoves';
import { BandsDeck } from './BacteriaPanelBandSections';
import { MorphDeck, MorphHero } from './BacteriaPanelMorphSections';
import { ModDeck, ModulationDockSection } from './BacteriaPanelStageSections';
import { BacteriaPresetMenu } from './BacteriaPresetMenu';
import { BacteriaSignalPath } from './BacteriaSignalPathSection';
import { BacteriaSplitRow } from './BacteriaSplitRow';

const SECTIONS = ['Signal', 'Motion', 'Shapes'] as const;
export type BacteriaSection = (typeof SECTIONS)[number];

type BacteriaPanelSectionProps = { panel: BacteriaPanelModel };

type SectionContentProps = BacteriaPanelSectionProps & {
    /** The modulation target another section asked Motion to add a route to. */
    requestedTarget?: string;
    onAddModulation: (targetParam: string) => void;
};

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

/** The chosen module; to its right, what moves the chosen band and how that band is routed. */
export const BacteriaSignalSection = ({ panel, onAddModulation }: SectionContentProps): ReactElement => (
    <>
        <BacteriaSplitRow panel={panel} />
        <BacteriaSignalPath panel={panel} />
        <div className="mt-1 flex flex-col gap-4 @[70rem]/bacteria-controls:flex-row @[70rem]/bacteria-controls:items-start @[70rem]/bacteria-controls:gap-5">
            <div className="min-w-0 @[70rem]/bacteria-controls:flex-1">
                <BandsDeck panel={panel} />
            </div>
            <span
                aria-hidden="true"
                className="daw-groove-y hidden h-[194px] w-0.5 shrink-0 @[70rem]/bacteria-controls:block"
            />
            <div className="flex min-w-0 flex-col justify-between gap-4 @[70rem]/bacteria-controls:h-[194px] @[70rem]/bacteria-controls:w-[342px] @[70rem]/bacteria-controls:shrink-0">
                <BacteriaBandMoves panel={panel} onAdd={onAddModulation} />
                <BacteriaBandRouting panel={panel} />
            </div>
        </div>
    </>
);

export const BacteriaMotionSection = ({ panel, requestedTarget }: SectionContentProps): ReactElement => (
    <>
        <CardPair first={<MorphHero panel={panel} />} second={<MorphDeck panel={panel} />} />
        <Card>
            <ModDeck panel={panel} />
        </Card>
        <ModulationDockSection panel={panel} requestedTarget={requestedTarget} />
    </>
);
