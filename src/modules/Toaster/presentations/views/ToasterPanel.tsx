import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { Row, Stack } from '#/components/layout';

import { PadMixer } from '../components/PadMixer';

import { KitShelf } from './toaster/kitShelf';
import { SectionCard, SelectedPadControls } from './toaster/panelControls';
import { PatternSection } from './toaster/patternSection';
import { PerformanceRow } from './toaster/performanceSection';
import { type ToasterPanelModel, type ToasterSection, useToasterPanel } from './toaster/useToasterPanel';

const TOASTER_SECTIONS: readonly ToasterSection[] = ['Kits', 'Pad', 'Pattern', 'Mixer'];

type TaskPaneProps = { panel: ToasterPanelModel };

function NoPadsFallback(): ReactElement {
    return (
        <Row justify="center" className="toaster-faceplate h-full min-h-0 rounded-[26px] p-6 text-center">
            <Stack gap={2}>
                <div className="text-[12px] font-semibold text-foreground">This kit has no pads</div>
                <div className="text-[10px] text-muted-foreground">
                    Load a kit from the shelf to restore the pad bay.
                </div>
            </Stack>
        </Row>
    );
}

function ToasterTaskPane({ panel }: TaskPaneProps): ReactElement {
    return (
        <Stack data-testid="toaster-task-pane" gap={3} className="min-w-0">
            <div className="text-[12px] font-semibold text-foreground">{panel.state.kit.name}</div>
            <Row gap={1} wrap role="group" aria-label="Toaster sections">
                {TOASTER_SECTIONS.map((name) => (
                    <DawPluginChip
                        key={name}
                        type="button"
                        size="sm"
                        tone="peach"
                        active={panel.section === name}
                        aria-pressed={panel.section === name}
                        onClick={() => panel.setSection(name)}
                    >
                        {name}
                    </DawPluginChip>
                ))}
            </Row>
            {panel.section === 'Kits' ? <KitShelf panel={panel} /> : null}
            {panel.section === 'Pad' && panel.selectedPad ? (
                <SelectedPadControls
                    deviceId={panel.deviceId}
                    selectedPadIndex={panel.state.selectedPadIndex}
                    selectedPad={panel.selectedPad}
                    capabilities={panel.capabilities}
                />
            ) : null}
            {panel.section === 'Pattern' ? <PatternSection panel={panel} /> : null}
            {panel.section === 'Mixer' ? (
                <SectionCard title="Pad mixer" detail="Per-pad level, pan, mute, and solo.">
                    <PadMixer pads={panel.state.kit.pads} onPadParam={panel.onPadParam} />
                </SectionCard>
            ) : null}
        </Stack>
    );
}

export const ToasterPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useToasterPanel(deviceId);
    if (!panel.selectedPad) {
        return <NoPadsFallback />;
    }
    return (
        <div
            className="toaster-faceplate @container min-h-full min-w-0 rounded-[26px] p-3"
            role="region"
            aria-label="Toaster controls"
        >
            <Stack gap={3}>
                <PerformanceRow panel={panel} />
                <ToasterTaskPane panel={panel} />
            </Stack>
        </div>
    );
};
