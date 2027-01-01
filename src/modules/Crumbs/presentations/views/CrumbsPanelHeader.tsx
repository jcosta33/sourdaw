import { type ReactElement } from 'react';

import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type CrumbsMode } from '../../models/CrumbsTypes';

const MODE_TABS = [
    { id: 'quick', label: 'Quick' },
    { id: 'drum', label: 'Drum' },
    { id: 'slice', label: 'Slice' },
    { id: 'warp', label: 'Warp' },
    { id: 'record', label: 'Record' },
] as const satisfies readonly { id: CrumbsMode; label: string }[];

type CrumbsPanelHeaderProps = {
    /** The loaded sample's file name, or null before one is loaded. */
    fileName: string | null;
    mode: CrumbsMode;
    tabsId: string;
    panelId: string;
    onModeChange: (mode: CrumbsMode) => void;
};

const SampleName = ({ fileName }: { fileName: string | null }): ReactElement => (
    <div className={cn('daw-recess h-7 w-[214px] max-w-full shrink-0 rounded-sm px-3', FORCED_EDGE_CLASS_NAME)}>
        <span
            aria-live="polite"
            title={fileName ?? undefined}
            className="block truncate text-center text-[12.5px] leading-[27px] text-text-primary"
        >
            {fileName ?? 'No sample'}
        </span>
    </div>
);

/** Crumbs' share of its window's title row: the loaded sample and the sampler's modes. */
export const CrumbsPanelHeader = ({
    fileName,
    mode,
    tabsId,
    panelId,
    onModeChange,
}: CrumbsPanelHeaderProps): ReactElement => (
    <DevicePanelHeaderSlots
        preset={<SampleName fileName={fileName} />}
        actions={
            <DawTabStrip
                label="Sampler mode"
                idPrefix={tabsId}
                items={MODE_TABS}
                activeId={mode}
                onChange={onModeChange}
                panelId={panelId}
                // The one-column grid lets the strip shrink in a narrow window, where its own arrows reach the rest.
                className="ml-2.5 grid grid-cols-[minmax(0,1fr)]"
                size="title"
            />
        }
    />
);
