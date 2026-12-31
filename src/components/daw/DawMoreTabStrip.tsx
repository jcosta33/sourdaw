import { type ReactElement, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { ChevronDown } from 'lucide-react';

import { useFontRevision } from '#/components/useFontRevision';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';

import {
    DawTabButton,
    type DawTabStripItem,
    getDawTabId,
    TAB_BOX_CLASS_NAMES,
    TAB_HEIGHT_CLASS_NAMES,
    tabStateClassName,
    useTabHandlers,
} from './DawTabStrip';
import { computeHiddenTabIndexes } from './dawMoreTabsLayout';

type DawMoreTabStripProps<TId extends string> = {
    /** Accessible name of the tablist. */
    label: string;
    /** Prefix of every tab's DOM id; see `getDawTabId`. */
    idPrefix: string;
    items: readonly DawTabStripItem<TId>[];
    activeId: TId;
    onChange: (id: TId) => void;
    /** DOM id of the tabpanel the tabs control; `aria-controls` is omitted without one. */
    panelId?: string;
    className?: string;
};

type MoreLayout = {
    /** The tab set and font revision the layout was measured for; a different key measures again. */
    measuredFor: string | null;
    hiddenIds: readonly string[];
    keyWidth: number;
};

const INITIAL_LAYOUT: MoreLayout = { measuredFor: null, hiddenIds: [], keyWidth: 0 };

// Margins count: tabs sit in a row with their own horizontal margins, and the row's width includes them.
const outerWidth = (element: HTMLElement): number => {
    const style = getComputedStyle(element);
    return (
        element.offsetWidth + (Number.parseFloat(style.marginLeft) || 0) + (Number.parseFloat(style.marginRight) || 0)
    );
};

const columnGapOf = (element: HTMLElement): number => Number.parseFloat(getComputedStyle(element).columnGap) || 0;

const isSameLayout = (previous: MoreLayout, next: MoreLayout): boolean =>
    previous.measuredFor === next.measuredFor &&
    previous.keyWidth === next.keyWidth &&
    previous.hiddenIds.join('\n') === next.hiddenIds.join('\n');

/**
 * The bottom dock's tab row. Tabs that do not fit wait behind one "N more" key after the last shown tab; the
 * key opens a menu of them in their normal order. Widths are measured while every tab is shown and remembered,
 * so a hidden tab keeps its width without being on screen.
 */
export const DawMoreTabStrip = <TId extends string>({
    label,
    idPrefix,
    items,
    activeId,
    onChange,
    panelId,
    className,
}: DawMoreTabStripProps<TId>): ReactElement => {
    const rowRef = useRef<HTMLDivElement>(null);
    const tablistRef = useRef<HTMLDivElement>(null);
    const keyRef = useRef<HTMLButtonElement>(null);
    const widthsRef = useRef(new Map<string, number>());
    const pendingFocusRef = useRef<TId | null>(null);
    const choseTabRef = useRef(false);
    const [layout, setLayout] = useState<MoreLayout>(INITIAL_LAYOUT);
    const [, setResizeCount] = useState(0);

    const itemKey = items.map((item) => item.id).join('\n');
    const fontRevision = useFontRevision();
    const measurementKey = `${itemKey}\n${fontRevision}`;
    // Every tab is shown for one layout pass after the tab set or the fonts change, so the pass can measure them.
    const showAll = layout.measuredFor !== measurementKey;
    // The key and its menu follow the last layout, so they stay mounted while every tab is shown for measuring.
    const hiddenItems = items.filter((item) => layout.hiddenIds.includes(item.id) && item.id !== activeId);
    const isHidden = (item: DawTabStripItem<TId>): boolean => !showAll && hiddenItems.includes(item);
    const tabHandlers = useTabHandlers(tablistRef, itemKey, 0);
    const menuOpenRef = useRef(false);

    const focusSelectedTab = (): void => {
        tablistRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    };

    useEffect(() => {
        const row = rowRef.current;
        if (!row) {
            return undefined;
        }
        const observer = new ResizeObserver(() => setResizeCount((count) => count + 1));
        observer.observe(row);
        return () => observer.disconnect();
    }, []);

    // Runs after every render: it reads the DOM, and the state it sets is compared, so a settled layout stops.
    useLayoutEffect(() => {
        const row = rowRef.current;
        const tablist = tablistRef.current;
        if (!row || !tablist) {
            return;
        }
        const tabElements = Array.from(tablist.querySelectorAll<HTMLElement>('[role="tab"]'));
        if (showAll) {
            items.forEach((item, index) => {
                const element = tabElements[index];
                if (element) {
                    widthsRef.current.set(item.id, outerWidth(element));
                }
            });
        }

        // Within one measurement the reserved width only grows: a label whose width changes with its count
        // cannot flip the hidden count back and forth. Measuring again starts from none.
        const keyElement = keyRef.current;
        const rememberedKeyWidth = showAll ? 0 : layout.keyWidth;
        const keyWidth = keyElement ? Math.max(rememberedKeyWidth, outerWidth(keyElement)) : rememberedKeyWidth;
        const tabWidths = items.map((item) => widthsRef.current.get(item.id) ?? 0);
        const hiddenIndexes = computeHiddenTabIndexes({
            tabWidths,
            gap: columnGapOf(tablist),
            availableWidth: row.clientWidth,
            moreKeyWidth: keyWidth,
            selectedIndex: items.findIndex((item) => item.id === activeId),
        });
        const next: MoreLayout = {
            measuredFor: measurementKey,
            hiddenIds: items.filter((_, index) => hiddenIndexes.includes(index)).map((item) => item.id),
            keyWidth,
        };

        // A focused tab that is about to be hidden moves focus to the selected tab, which is never hidden.
        const focusedTabIndex = tabElements.findIndex((element) => element === document.activeElement);
        const focusedTabHidden = focusedTabIndex !== -1 && hiddenIndexes.includes(focusedTabIndex);
        const focusedKeyGone = document.activeElement === keyElement && next.hiddenIds.length === 0;
        // The menu's focus sits in its portal, so a key that unmounts while the menu is open is caught here.
        const keyGoneWhileMenuOpen = keyElement === null && menuOpenRef.current;
        if (keyGoneWhileMenuOpen) {
            menuOpenRef.current = false;
        }
        if (focusedTabHidden || focusedKeyGone || keyGoneWhileMenuOpen) {
            focusSelectedTab();
        }

        setLayout((previous) => (isSameLayout(previous, next) ? previous : next));
    });

    // A tab chosen from the menu is shown on the render that selects it, so focus moves to it once it is in the row.
    useLayoutEffect(() => {
        const pendingId = pendingFocusRef.current;
        if (pendingId === null || pendingId !== activeId) {
            return;
        }
        const chosenTab = document.getElementById(getDawTabId(idPrefix, pendingId));
        pendingFocusRef.current = null;
        chosenTab?.focus();
    });

    // A menu that closes without a choice, or a key that unmounted after one, must not leave the flag set.
    const handleMenuOpenChange = (open: boolean): void => {
        menuOpenRef.current = open;
        if (open) {
            choseTabRef.current = false;
        }
    };

    const chooseTab = (id: TId): void => {
        pendingFocusRef.current = id;
        choseTabRef.current = true;
        onChange(id);
    };

    const tabStopId = items.some((item) => item.id === activeId) ? activeId : items[0]?.id;

    return (
        <div
            ref={rowRef}
            // Scrolls rather than spilling over the mixer keys beside it in a very narrow column.
            className={cn('flex min-w-0 items-center overflow-x-auto scrollbar-none!', className)}
        >
            <div ref={tablistRef} role="tablist" aria-label={label} className="flex shrink-0">
                {items.map((item) => (
                    <DawTabButton
                        key={item.id}
                        {...tabHandlers}
                        item={item}
                        id={getDawTabId(idPrefix, item.id)}
                        panelId={panelId}
                        selected={item.id === activeId}
                        tabStop={item.id === tabStopId}
                        size="regular"
                        placement="main"
                        equalWidth={false}
                        tabClassName={undefined}
                        hidden={isHidden(item)}
                        onSelect={() => onChange(item.id)}
                    />
                ))}
            </div>

            {hiddenItems.length > 0 ? (
                <DropdownMenu onOpenChange={handleMenuOpenChange}>
                    <DropdownMenuTrigger asChild>
                        <Button
                            ref={keyRef}
                            type="button"
                            variant="bare"
                            size="bare"
                            aria-haspopup="menu"
                            aria-label={`${hiddenItems.length} more ${hiddenItems.length === 1 ? 'tab' : 'tabs'}`}
                            className={cn(
                                TAB_BOX_CLASS_NAMES.regular,
                                TAB_HEIGHT_CLASS_NAMES.regular,
                                tabStateClassName(false, 'regular', 'main'),
                                'shrink-0 tabular-nums focus-visible:daw-forced-focus'
                            )}
                        >
                            {`${hiddenItems.length} more`}
                            <ChevronDown className="size-3" aria-hidden="true" />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                        align="end"
                        onCloseAutoFocus={(event) => {
                            // A chosen tab takes the focus itself; a key that has gone hands it to the selected tab.
                            if (choseTabRef.current) {
                                choseTabRef.current = false;
                                event.preventDefault();
                                return;
                            }
                            if (keyRef.current === null) {
                                event.preventDefault();
                                focusSelectedTab();
                            }
                        }}
                    >
                        {hiddenItems.map((item) => (
                            <DropdownMenuItem
                                key={item.id}
                                aria-label={item.lamp?.on ? `${item.label}, ${item.lamp.label}` : undefined}
                                onSelect={() => chooseTab(item.id)}
                            >
                                {item.label}
                            </DropdownMenuItem>
                        ))}
                    </DropdownMenuContent>
                </DropdownMenu>
            ) : null}
        </div>
    );
};
