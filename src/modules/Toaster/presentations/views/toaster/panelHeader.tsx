import { type ReactElement } from 'react';

import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Button } from '#/components/ui/button';

import { closeKitsOnEscape, getKitsKeyId } from './kitsKey';
import { getSequenceBoxId, getViewTabPrefix } from './sequenceBoxId';
import { type ToasterPanelModel, type ToasterView } from './useToasterPanel';

const VIEW_TABS: readonly { id: ToasterView; label: string }[] = [
    { id: 'Pattern', label: 'Pattern' },
    { id: 'Mixer', label: 'Mixer' },
];

type PanelSectionProps = { panel: ToasterPanelModel };

// An open list shows on its key as a pressed key does: pressed in, with the brighter label.
const KITS_OPEN_CLASS_NAME = 'aria-expanded:daw-key-on aria-expanded:[--key-text:var(--color-text-primary)]';

/** The key that opens the kit list over the sequence box. */
function KitsKey({ panel }: PanelSectionProps): ReactElement {
    return (
        <Button
            id={getKitsKeyId(panel.deviceId)}
            type="button"
            size="panel"
            className={KITS_OPEN_CLASS_NAME}
            aria-expanded={panel.isKitsOpen}
            aria-controls={panel.isKitsOpen ? getSequenceBoxId(panel.deviceId) : undefined}
            onClick={panel.onToggleKits}
            onKeyDown={(event) => closeKitsOnEscape(event, panel)}
        >
            Kits
        </Button>
    );
}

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
            <KitsKey panel={panel} />
        </>
    );
}

/** With the kit shelf open neither view shows, so neither tab is selected. */
function ViewTabs({ panel }: PanelSectionProps): ReactElement {
    return (
        <DawTabStrip<ToasterView | 'Kits'>
            label="View"
            idPrefix={getViewTabPrefix(panel.deviceId)}
            items={VIEW_TABS}
            activeId={panel.isKitsOpen ? 'Kits' : panel.view}
            onChange={(view) => {
                if (view !== 'Kits') {
                    panel.onShowView(view);
                }
            }}
            panelId={panel.isKitsOpen ? undefined : getSequenceBoxId(panel.deviceId)}
            className="w-[172px]"
            // The strip's own 4px above and below a tab would make the title row taller than its keys do.
            tabClassName="my-px"
            equalWidth
        />
    );
}

export const PanelHeader = ({ panel, hasViews }: PanelSectionProps & { hasViews: boolean }): ReactElement => (
    <DevicePanelHeaderSlots
        preset={<KitChooser panel={panel} />}
        actions={hasViews ? <ViewTabs panel={panel} /> : undefined}
    />
);
