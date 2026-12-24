/**
 * The window's tab row: the section tabs, and the output readouts at its right end where there is room.
 * A high window holds it under the title row; a low one puts it first in the scrolling content.
 */
import { type ReactElement, type RefObject, useLayoutEffect, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';

import { OutputReadouts } from './OutputReadouts';
import { SectionNav, type FermenterSection } from './SectionNav';

type SectionRowProps = {
    /** The row is inside the panel, so it sets for itself what the window's tab slot sets for its content. */
    inBody: boolean;
    /** Carries the id of a focused tab from the row that is leaving to the one that replaces it. */
    focusedTabRef: RefObject<string | null>;
    deviceId: string;
    showReadouts: boolean;
    active: FermenterSection;
    onChange: (section: FermenterSection) => void;
    idPrefix: string;
    panelId: string;
};

export const SectionRow = ({
    inBody,
    focusedTabRef,
    deviceId,
    showReadouts,
    ...navigation
}: SectionRowProps): ReactElement => {
    const rowRef = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        const row = rowRef.current;
        if (focusedTabRef.current) {
            document.getElementById(focusedTabRef.current)?.focus();
            focusedTabRef.current = null;
        }
        return () => {
            // Read while the row is still in the page; once it is gone, focus is on the body.
            const focused = document.activeElement;
            if (focused?.role === 'tab' && row?.contains(focused)) {
                focusedTabRef.current = focused.id;
            }
        };
    }, [focusedTabRef]);

    return (
        <div
            ref={rowRef}
            className={cn(
                'flex min-w-0 shrink-0',
                inBody &&
                    '[--daw-tab-strip-side-padding:var(--device-window-inset,0px)] [&_button]:focus-visible:ring-inset',
                // With the readouts at the end, the strip stops short of the window's edge and its resize handle.
                showReadouts && '[--daw-tab-strip-end-inset:0px]',
                !showReadouts && inBody && '[--daw-tab-strip-end-inset:5px]'
            )}
        >
            <div className="min-w-0 flex-1">
                <SectionNav {...navigation} />
            </div>
            {showReadouts ? (
                // The strip draws the row's foot line only as far as it reaches; this carries it to the edge.
                <div className="flex shrink-0 items-center border-b border-shadow-edge pr-[var(--device-window-inset,0px)] pl-2 shadow-[0_1px_0_var(--color-edge-sheet)]">
                    <OutputReadouts deviceId={deviceId} />
                </div>
            ) : null}
        </div>
    );
};
