/**
 * The window's tab row: the section tabs, and the output readouts at its right end where there is room.
 */
import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';

import { OutputReadouts } from './OutputReadouts';
import { SectionNav, type FermenterSection } from './SectionNav';

type SectionRowProps = {
    rowRef: (element: HTMLElement | null) => void;
    deviceId: string;
    showReadouts: boolean;
    /** A row action such as the Editor key that returns from the presets. */
    action?: ReactNode;
    active: FermenterSection;
    onChange: (section: FermenterSection) => void;
    idPrefix: string;
    panelId: string;
};

export const SectionRow = ({
    rowRef,
    deviceId,
    showReadouts,
    action,
    ...navigation
}: SectionRowProps): ReactElement => (
    // With the readouts at the end, the strip stops short of the window's edge and its resize handle.
    <div ref={rowRef} className={cn('flex min-w-0', showReadouts && '[--daw-tab-strip-end-inset:0px]')}>
        <div className="min-w-0 flex-1">
            <SectionNav {...navigation} />
        </div>
        {action ? <div className="flex shrink-0 items-center pl-2">{action}</div> : null}
        {showReadouts ? (
            // The strip draws the row's foot line only as far as it reaches; this carries it to the edge.
            <div className="flex shrink-0 items-center border-b border-shadow-edge pr-[var(--device-window-inset,0px)] pl-2 shadow-[0_1px_0_var(--color-edge-sheet)]">
                <OutputReadouts deviceId={deviceId} />
            </div>
        ) : null}
    </div>
);
