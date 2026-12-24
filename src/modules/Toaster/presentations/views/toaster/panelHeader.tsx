import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Button } from '#/components/ui/button';

import { getSequenceBoxId } from './sequenceBoxId';
import { type ToasterPanelModel, type ToasterView } from './useToasterPanel';

const TOASTER_VIEWS: readonly ToasterView[] = ['Pattern', 'Mixer'];

type PanelSectionProps = { panel: ToasterPanelModel };

function KitChooser({ panel }: PanelSectionProps): ReactElement {
    return (
        <>
            <DevicePresetSlot
                name={panel.state.kit.name}
                previousLabel="Previous kit"
                nextLabel="Next kit"
                onPrevious={panel.onPreviousKit}
                onNext={panel.onNextKit}
            />
            <Button
                type="button"
                size="panel"
                aria-expanded={panel.isKitsOpen}
                aria-controls={panel.isKitsOpen ? getSequenceBoxId(panel.deviceId) : undefined}
                onClick={panel.onToggleKits}
            >
                Kits
            </Button>
        </>
    );
}

function ViewSwitch({ panel }: PanelSectionProps): ReactElement {
    return (
        <DawKeySlot size="panel" role="group" aria-label="View" className="w-[172px]">
            {TOASTER_VIEWS.map((view) => (
                <Button
                    key={view}
                    type="button"
                    variant="segment"
                    size="panel-segment"
                    aria-pressed={!panel.isKitsOpen && panel.view === view}
                    onClick={() => panel.onShowView(view)}
                >
                    {view}
                </Button>
            ))}
        </DawKeySlot>
    );
}

export const PanelHeader = ({ panel, hasViews }: PanelSectionProps & { hasViews: boolean }): ReactElement => (
    <DevicePanelHeaderSlots
        preset={<KitChooser panel={panel} />}
        actions={hasViews ? <ViewSwitch panel={panel} /> : undefined}
    />
);
