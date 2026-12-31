import { type ReactElement, useId } from 'react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { DawSegmentGroup } from '#/components/daw/DawSegmentGroup';

import { SettingGroup, SettingRow } from '../preferencesShared';

import type { Preferences } from '../../../models/Preferences';

type SectionProps = {
    prefs: Preferences;
    update: (partial: Partial<Preferences>) => void;
};

type Side = Preferences['panelPlacementSidebar'];

type Panel = {
    label: string;
    /** The name the small picture has room for. */
    short: string;
    sideOf: (prefs: Preferences) => Side;
    patch: (side: Side) => Partial<Preferences>;
};

// In the order the app docks them, from the left, on either side of the timeline.
const PANELS: readonly Panel[] = [
    {
        label: 'Browser (Sidebar)',
        short: 'Browser',
        sideOf: (prefs) => prefs.panelPlacementSidebar,
        patch: (panelPlacementSidebar) => ({ panelPlacementSidebar }),
    },
    {
        label: 'Inspector',
        short: 'Inspector',
        sideOf: (prefs) => prefs.panelPlacementInspector,
        patch: (panelPlacementInspector) => ({ panelPlacementInspector }),
    },
    {
        label: 'Chat Panel',
        short: 'Chat',
        sideOf: (prefs) => prefs.panelPlacementChat,
        patch: (panelPlacementChat) => ({ panelPlacementChat }),
    },
    {
        label: 'AI Generation',
        short: 'AI',
        sideOf: (prefs) => prefs.panelPlacementAi,
        patch: (panelPlacementAi) => ({ panelPlacementAi }),
    },
];

const PLACEMENT_FACT = 'The side of the screen each panel docks to.';

const SIDE_OPTIONS: { value: Side; label: string }[] = [
    { value: 'left', label: 'Left' },
    { value: 'right', label: 'Right' },
];

function describeSide(panels: readonly Panel[], side: Side): string[] {
    if (panels.length === 0) {
        return [];
    }
    return [`On the ${side}: ${panels.map((panel) => panel.short).join(', ')}.`];
}

const DockedPanels = ({ panels }: { panels: readonly Panel[] }): ReactElement => (
    <>
        {panels.map((panel) => (
            <span
                key={panel.short}
                className="flex w-[30px] min-w-0 items-center justify-center rounded-sm bg-choice-fill text-[11px] leading-[14px] text-text-secondary forced-colors:border forced-colors:border-[CanvasText]"
            >
                <span className="rotate-180 [writing-mode:vertical-rl]">{panel.short}</span>
            </span>
        ))}
    </>
);

/** The window in small: each panel on the side it docks to, the timeline between them. */
const PlacementPicture = ({ prefs }: { prefs: Preferences }): ReactElement => {
    const left = PANELS.filter((panel) => panel.sideOf(prefs) === 'left');
    const right = PANELS.filter((panel) => panel.sideOf(prefs) === 'right');

    return (
        <div
            role="img"
            aria-label={[...describeSide(left, 'left'), ...describeSide(right, 'right')].join(' ')}
            className="flex h-[134px] w-full max-w-[224px] gap-[3px] rounded-sm daw-recess bg-surface-base p-1.5 forced-colors:border forced-colors:border-[CanvasText]"
        >
            <DockedPanels panels={left} />
            <span className="flex min-w-0 flex-1 flex-col justify-center gap-[15px] px-1">
                {[0, 1, 2, 3].map((line) => (
                    <span key={line} className="border-t border-dashed border-text-tertiary" />
                ))}
            </span>
            <DockedPanels panels={right} />
        </div>
    );
};

/** Where each side panel docks, with a picture that follows the choices. */
export const LayoutSection = ({ prefs, update }: SectionProps): ReactElement => {
    const headingId = useId();
    const factId = useId();

    return (
        <SettingGroup>
            <section aria-labelledby={headingId} aria-describedby={factId}>
                <div className="mb-3 flex items-center gap-1.5">
                    <h3 id={headingId} className="text-[13px] leading-[18px] text-text-secondary">
                        Panel Placement
                    </h3>
                    <DawInfoTip about="Panel Placement">{PLACEMENT_FACT}</DawInfoTip>
                    <span id={factId} hidden>
                        {PLACEMENT_FACT}
                    </span>
                </div>

                <div className="grid grid-cols-[minmax(0,1fr)_224px] items-start gap-5 @max-[780px]:grid-cols-1">
                    <div className="flex flex-col gap-4">
                        {PANELS.map((panel) => (
                            <SettingRow key={panel.label} label={panel.label}>
                                <div className="min-w-0 flex-1">
                                    <DawSegmentGroup
                                        label={panel.label}
                                        options={SIDE_OPTIONS}
                                        value={panel.sideOf(prefs)}
                                        onChange={(side) => update(panel.patch(side))}
                                    />
                                </div>
                            </SettingRow>
                        ))}
                    </div>
                    <PlacementPicture prefs={prefs} />
                </div>
            </section>
        </SettingGroup>
    );
};
