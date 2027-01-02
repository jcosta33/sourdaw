import {
    type ComponentType,
    type CSSProperties,
    type FocusEvent,
    type KeyboardEvent,
    type ReactElement,
    type RefObject,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { ChevronLeft, ChevronRight } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

export type DawTabStripItem<TId extends string> = {
    id: TId;
    label: string;
    icon?: ComponentType<{ className?: string }>;
    /** A small lamp before the label. While it is on, `label` is read with the tab. */
    lamp?: { on: boolean; label: string };
    /** Classes applied to this tab in every state. */
    className?: string;
    /** Classes applied while this tab is the selected one. */
    activeClassName?: string;
    /** Extra attributes for the tab element, such as `data-testid` or `data-onboarding` hooks. */
    attributes?: Record<string, string>;
};

type DawTabStripProps<TId extends string> = {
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
    scrollerClassName?: string;
    tabClassName?: string;
    /**
     * `browser` makes the tabs 26px tall. `panel` is a device panel's row: 36px with its foot line, each tab's
     * 35px box holding a 26px pressed shape. `title` stands in a window's title row: 28px tabs that are the
     * whole row, with no foot line. Every other strip keeps 25px.
     */
    size?: DawTabStripSize;
    /** Tabs share the strip's width but never shrink below their label; otherwise each keeps its natural width. */
    equalWidth?: boolean;
    /**
     * `main` presses the chosen tab into the sheet. `nested` is for tabs inside a tab: one 26px group with a line
     * round it, the chosen tab a flat fill inside.
     */
    placement?: DawTabStripPlacement;
};

type DawTabStripSize = 'regular' | 'browser' | 'panel' | 'title';

type DawTabStripPlacement = 'main' | 'nested';

export const TAB_HEIGHT_CLASS_NAMES: Record<DawTabStripSize, string> = {
    regular: 'h-[25px]',
    browser: 'h-[26px]',
    panel: 'h-[35px]',
    title: 'h-[28px]',
};

// The regular and browser tabs are 25px or 26px tall, but their hit area still reaches 28px or 29px: the
// invisible `before` fills the 1.5px on each side.
const COMPACT_TAB_BOX =
    'relative flex items-center gap-1 rounded-md mx-px my-1 px-[11px] before:absolute before:inset-x-0 before:-inset-y-[1.5px] text-[12px] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring';

export const TAB_BOX_CLASS_NAMES: Record<DawTabStripSize, string> = {
    regular: COMPACT_TAB_BOX,
    browser: COMPACT_TAB_BOX,
    // The pressed shape covers the box's sides, so the focus ring is drawn over it, and the box draws none itself.
    panel: 'relative flex items-center rounded-md text-[12.5px] leading-[1.3] focus-visible:ring-0 focus-visible:after:absolute focus-visible:after:inset-0 focus-visible:after:rounded-md focus-visible:after:ring-1 focus-visible:after:ring-inset focus-visible:after:ring-ring',
    // The box is the face, so the ring goes on it, inside the edge where the scroller cannot clip it.
    title: 'relative flex items-center gap-1 rounded-sm px-3 text-[12.5px] leading-[1.3] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
};

// The line's 1px and the 1px inside it leave each nested tab 22px. Its hit area stops at its own box, because
// the scroller would otherwise scroll up and down by the overhang.
const NESTED_GROUP_CLASS_NAME = cn('h-[26px]', KEY_GROUP_LINE_CLASS_NAME);
const NESTED_TAB_CLASS_NAME = 'h-[22px] m-0 rounded-[3px] before:inset-y-0';

const tabWidthClassName = (equalWidth: boolean): string => (equalWidth ? 'flex-1 min-w-max' : 'shrink-0');

const chosenFaceClassName = (placement: DawTabStripPlacement): string =>
    placement === 'main' ? 'daw-recess daw-forced-on' : 'bg-choice-fill daw-forced-on';

// The mockup's `.dt`: a main tab's selected one is pressed into the sheet and its label is bright. The others
// sit flat on the sheet with a dimmer label. A nested tab's selected one lies flat on a quiet fill instead.
// Neither state changes the tab's size, so the label stays put. Forced colours draw the selected tab's
// Highlight foot over it.
export const tabStateClassName = (
    selected: boolean,
    size: DawTabStripSize,
    placement: DawTabStripPlacement
): string => {
    if (!selected) {
        return placement === 'main'
            ? 'text-choice-idle hover:text-choice'
            : 'text-choice-idle hover:bg-choice-fill-hover hover:text-choice';
    }
    // A panel tab is taller than its chosen face, which `TabContent` draws.
    return size === 'panel' ? 'text-choice' : cn(chosenFaceClassName(placement), 'text-choice');
};

// Forced colours repaint the two fills alike, so there a lamp that is off is a ring and one that is on is filled.
const TabLamp = ({ on }: { on: boolean }): ReactElement => (
    <span
        data-slot="tab-lamp"
        aria-hidden="true"
        className={cn(
            'mr-[3px] size-1 shrink-0 rounded-full',
            on
                ? 'daw-led [--lamp:var(--color-lamp)]'
                : 'bg-(--color-lamp-off) forced-colors:border forced-colors:border-[CanvasText] forced-colors:bg-[Canvas]'
        )}
    />
);

const TabContent = ({
    size,
    placement,
    selected,
    item: { icon: Icon, label, lamp },
}: {
    size: DawTabStripSize;
    placement: DawTabStripPlacement;
    selected: boolean;
    item: DawTabStripItem<string>;
}): ReactElement => {
    const content = (
        <>
            {lamp ? <TabLamp on={lamp.on} /> : null}
            {Icon ? <Icon className="size-3" /> : null}
            {label}
            {lamp?.on ? <span className="sr-only">{`, ${lamp.label}`}</span> : null}
        </>
    );
    if (size !== 'panel') {
        return content;
    }
    return (
        <span
            data-slot="tab-shape"
            className={cn(
                'flex h-[26px] items-center gap-1 rounded-md px-[11px]',
                selected && chosenFaceClassName(placement)
            )}
        >
            {content}
        </span>
    );
};

/** Width of a scroll arrow (the `w-6` button); the scroller is transparent under it. */
const ARROW_WIDTH_PX = 24;
/** Where the scroller's fade ends and it is fully opaque; a revealed tab is kept clear of it. */
const EDGE_FADE_PX = 36;

// The browser's tabs sit under narrower arrows, so their fade covers only the arrow itself.
const edgeFadePx = (size: DawTabStripSize): number => (size === 'browser' ? ARROW_WIDTH_PX : EDGE_FADE_PX);
const scrollPaddingClassName = (size: DawTabStripSize): string => (size === 'browser' ? 'scroll-px-6' : 'scroll-px-9');

const SCROLL_STEP_PX = 80;
const EDGE_EPSILON_PX = 1;

const ARROW_STEPS: Record<string, number> = {
    ArrowRight: 1,
    ArrowLeft: -1,
};

/** The DOM id a tab receives, for a panel's `aria-labelledby`. */
export const getDawTabId = (idPrefix: string, id: string): string => `${idPrefix}-${id}`;

const targetIndexForKey = (key: string, currentIndex: number, count: number): number | undefined => {
    if (key === 'Home') {
        return 0;
    }
    if (key === 'End') {
        return count - 1;
    }
    const step = ARROW_STEPS[key];
    if (step === undefined) {
        return undefined;
    }
    return (currentIndex + step + count) % count;
};

// Scrolls only this strip. `scrollIntoView` would also scroll every ancestor that clips the tab.
// The browser clamps the assignment, so the first and last tab never overshoot.
const revealTab = (scroller: HTMLElement, tab: HTMLElement, fadePx: number): void => {
    const scrollerBox = scroller.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    const hiddenLeft = scrollerBox.left + fadePx - tabBox.left;
    if (hiddenLeft > 0) {
        scroller.scrollLeft -= hiddenLeft;
        return;
    }
    const hiddenRight = tabBox.right - (scrollerBox.right - fadePx);
    if (hiddenRight > 0) {
        scroller.scrollLeft += hiddenRight;
    }
};

type ScrollEdges = { canScrollLeft: boolean; canScrollRight: boolean };

const readScrollEdges = (scroller: Element): ScrollEdges => {
    const overflow = scroller.scrollWidth - scroller.clientWidth;
    return {
        canScrollLeft: scroller.scrollLeft > EDGE_EPSILON_PX,
        canScrollRight: overflow > EDGE_EPSILON_PX && scroller.scrollLeft < overflow - EDGE_EPSILON_PX,
    };
};

/** The part of a strip's scroller where a tab shows: its box, less each end that a scroll arrow lies over. */
export const getDawTabStripShownBounds = (scroller: Element): Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left'> => {
    const { top, right, bottom, left } = scroller.getBoundingClientRect();
    const { canScrollLeft, canScrollRight } = readScrollEdges(scroller);
    return {
        top,
        bottom,
        left: canScrollLeft ? left + ARROW_WIDTH_PX : left,
        right: canScrollRight ? right - ARROW_WIDTH_PX : right,
    };
};

// Fades only the sides that have hidden tabs. Each fade is transparent under its arrow and opaque by fadePx.
const edgeMaskStyle = ({ canScrollLeft, canScrollRight }: ScrollEdges, fadePx: number): CSSProperties | undefined => {
    if (!canScrollLeft && !canScrollRight) {
        return undefined;
    }
    const leftStop = canScrollLeft ? `transparent 0, transparent ${ARROW_WIDTH_PX}px, #000 ${fadePx}px` : '#000 0';
    const rightStop = canScrollRight
        ? `#000 calc(100% - ${fadePx}px), transparent calc(100% - ${ARROW_WIDTH_PX}px), transparent 100%`
        : '#000 100%';
    const mask = `linear-gradient(to right, ${leftStop}, ${rightStop})`;
    return { maskImage: mask, WebkitMaskImage: mask };
};

// Tracks whether more content exists on either side of the scroller. `itemKey` re-subscribes when the
// tab set changes, because a ResizeObserver on the scroller does not see its content grow.
const useScrollEdges = (scrollRef: RefObject<HTMLDivElement | null>, itemKey: string): ScrollEdges => {
    const [edges, setEdges] = useState<ScrollEdges>({ canScrollLeft: false, canScrollRight: false });

    useEffect(() => {
        const element = scrollRef.current;
        if (!element) {
            return undefined;
        }

        let frame = 0;
        const updateScrollState = () => {
            setEdges(readScrollEdges(element));
        };
        const scheduleUpdate = () => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(updateScrollState);
        };

        scheduleUpdate();
        element.addEventListener('scroll', scheduleUpdate, { passive: true });
        const observer = new ResizeObserver(scheduleUpdate);
        observer.observe(element);

        return () => {
            cancelAnimationFrame(frame);
            element.removeEventListener('scroll', scheduleUpdate);
            observer.disconnect();
        };
    }, [scrollRef, itemKey]);

    return edges;
};

const useRevealSelectedTab = (
    scrollRef: RefObject<HTMLDivElement | null>,
    activeId: string,
    itemKey: string,
    fadePx: number
): void => {
    useEffect(() => {
        const scroller = scrollRef.current;
        const selected = scroller?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
        if (scroller && selected) {
            revealTab(scroller, selected, fadePx);
        }
    }, [scrollRef, activeId, itemKey, fadePx]);
};

type TabFocusHandlers = {
    handleTabFocus: (event: FocusEvent<HTMLButtonElement>) => void;
    handleTabBlur: (event: FocusEvent<HTMLButtonElement>) => void;
};

const useTabFocusRecovery = (scrollRef: RefObject<HTMLDivElement | null>, itemKey: string): TabFocusHandlers => {
    const focusedTabRef = useRef<HTMLButtonElement>(null);

    useLayoutEffect(() => {
        const focusedTab = focusedTabRef.current;
        const ownerDoc = scrollRef.current?.ownerDocument ?? focusedTab?.ownerDocument ?? document;
        const activeElement = ownerDoc.activeElement;
        if (!focusedTab || focusedTab.isConnected) {
            return;
        }
        focusedTabRef.current = null;
        if (activeElement !== ownerDoc.body && activeElement !== ownerDoc.documentElement) {
            return;
        }
        scrollRef.current?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]')?.focus();
    }, [scrollRef, itemKey]);

    const handleTabFocus = (event: FocusEvent<HTMLButtonElement>): void => {
        focusedTabRef.current = event.currentTarget;
    };

    const handleTabBlur = (event: FocusEvent<HTMLButtonElement>): void => {
        const blurredTab = event.currentTarget;
        if (focusedTabRef.current !== blurredTab) {
            return;
        }
        if (event.relatedTarget !== null) {
            focusedTabRef.current = null;
            return;
        }
        // Chromium fires blur (relatedTarget null) on a focused element as it is
        // removed from the DOM, before React's layout effect runs. Defer clearing
        // to a microtask so an unmounted tab is disconnected by then while
        // useRecoverTabFocus has already used the ref, whereas an intentional blur
        // to the page leaves the tab connected and clears the ref.
        queueMicrotask(() => {
            const ownerDoc = blurredTab.ownerDocument;
            if (
                focusedTabRef.current === blurredTab &&
                blurredTab.isConnected &&
                ownerDoc.activeElement !== blurredTab
            ) {
                focusedTabRef.current = null;
            }
        });
    };

    return { handleTabFocus, handleTabBlur };
};

type ScrollEdgeButtonProps = {
    direction: 'left' | 'right';
    visible: boolean;
    scrollRef: RefObject<HTMLDivElement | null>;
    fadePx: number;
};

/** The tab whose focus replaces a hidden scroll arrow: a fully visible one at the reached end, else the tab stop. */
const tabToFocusAfterHide = (
    scroller: HTMLElement,
    direction: 'left' | 'right',
    fadePx: number
): HTMLElement | undefined => {
    const scrollerBox = scroller.getBoundingClientRect();
    const tabs = Array.from(scroller.querySelectorAll<HTMLElement>('[role="tab"]'));
    const inView = tabs.filter((tab) => {
        const box = tab.getBoundingClientRect();
        return box.left >= scrollerBox.left + fadePx && box.right <= scrollerBox.right - fadePx;
    });
    const tabStop = tabs.find((tab) => tab.getAttribute('tabindex') === '0');
    if (tabStop !== undefined && inView.includes(tabStop)) {
        return tabStop;
    }
    return (direction === 'left' ? inView[0] : inView[inView.length - 1]) ?? tabStop;
};

const ScrollEdgeButton = ({ direction, visible, scrollRef, fadePx }: ScrollEdgeButtonProps): ReactElement => {
    const buttonRef = useRef<HTMLButtonElement>(null);
    const Chevron = direction === 'left' ? ChevronLeft : ChevronRight;
    const scrollStepPx = direction === 'left' ? -SCROLL_STEP_PX : SCROLL_STEP_PX;

    useEffect(() => {
        const button = buttonRef.current;
        const ownerDoc = button?.ownerDocument ?? scrollRef.current?.ownerDocument ?? document;
        if (visible || ownerDoc.activeElement !== button) {
            return;
        }
        const scroller = scrollRef.current;
        if (!scroller) {
            return;
        }
        // The affordance hides when the strip reaches this end. Focus goes to a tab that is fully in
        // view there, so the handoff neither shows an off-screen focus nor scrolls the reached end
        // back. The programmatic focus still matches :focus-visible and runs the tab's keyboard focus
        // reveal, so restore this scroll position after the handoff.
        const scrollLeft = scroller.scrollLeft;
        tabToFocusAfterHide(scroller, direction, fadePx)?.focus({ preventScroll: true });
        scroller.scrollLeft = scrollLeft;
    }, [direction, fadePx, scrollRef, visible]);

    return (
        <Button
            ref={buttonRef}
            variant="bare"
            size="bare"
            type="button"
            className={cn(
                'absolute inset-y-0 z-10 flex w-6 items-center justify-center bg-[var(--daw-tab-strip-arrow-ground,var(--color-surface-base))] transition-opacity',
                // A frame whose edge lies over the strip's right end says by how much.
                direction === 'left' ? 'left-0' : 'right-[var(--daw-tab-strip-end-inset,0px)]',
                visible ? 'opacity-100' : 'pointer-events-none opacity-0'
            )}
            onClick={() => scrollRef.current?.scrollBy({ left: scrollStepPx, behavior: 'smooth' })}
            aria-label={`Scroll tabs ${direction}`}
            tabIndex={visible ? 0 : -1}
        >
            <Chevron className="size-3 text-muted-foreground" aria-hidden="true" />
        </Button>
    );
};

const moveFocusForKey = (event: KeyboardEvent<HTMLButtonElement>, scroller: HTMLElement): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) {
        return;
    }
    // A tab hidden behind a "more" key is not on screen, so arrows skip it.
    const tabs = Array.from(scroller.querySelectorAll<HTMLElement>('[role="tab"]:not([hidden])'));
    const currentIndex = tabs.indexOf(event.currentTarget);
    if (currentIndex === -1) {
        return;
    }
    const nextIndex = targetIndexForKey(event.key, currentIndex, tabs.length);
    if (nextIndex === undefined) {
        return;
    }
    event.preventDefault();
    // The global shortcut layer would otherwise read Home and End as playhead seeks.
    event.stopPropagation();
    tabs[nextIndex]?.focus();
};

export type TabHandlers = TabFocusHandlers & {
    handleTabKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
};

export const useTabHandlers = (
    scrollRef: RefObject<HTMLDivElement | null>,
    itemKey: string,
    fadePx: number
): TabHandlers => {
    const recovery = useTabFocusRecovery(scrollRef, itemKey);

    // The browser's own scroll on focus can leave a tab under an arrow. A pressed tab stays put: moving it on
    // press would take it from under the pointer before the click.
    const revealKeyboardFocus = (tab: HTMLElement): void => {
        const scroller = scrollRef.current;
        if (scroller && tab.matches(':focus-visible')) {
            revealTab(scroller, tab, fadePx);
        }
    };

    const handleTabFocus = (event: FocusEvent<HTMLButtonElement>): void => {
        recovery.handleTabFocus(event);
        revealKeyboardFocus(event.currentTarget);
    };

    const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        const scroller = scrollRef.current;
        if (!scroller) {
            return;
        }
        moveFocusForKey(event, scroller);
    };

    return { handleTabFocus, handleTabBlur: recovery.handleTabBlur, handleTabKeyDown };
};

// A supplied `aria-label` replaces the tab's content as its name, so a lit lamp's label has to be added to it.
const tabAttributes = ({ attributes, lamp }: DawTabStripItem<string>): DawTabStripItem<string>['attributes'] => {
    const suppliedName = attributes?.['aria-label'];
    if (!lamp?.on || suppliedName === undefined) {
        return attributes;
    }
    return { ...attributes, 'aria-label': `${suppliedName}, ${lamp.label}` };
};

type DawTabButtonProps = TabHandlers & {
    item: DawTabStripItem<string>;
    id: string;
    panelId: string | undefined;
    selected: boolean;
    tabStop: boolean;
    size: DawTabStripSize;
    placement: DawTabStripPlacement;
    equalWidth: boolean;
    tabClassName: string | undefined;
    /** Takes the tab out of the layout; only a strip that hides tabs behind a menu sets it. */
    hidden?: boolean;
    onSelect: () => void;
};

export const DawTabButton = ({
    item,
    id,
    panelId,
    selected,
    tabStop,
    size,
    placement,
    equalWidth,
    tabClassName,
    hidden,
    onSelect,
    handleTabFocus,
    handleTabBlur,
    handleTabKeyDown,
}: DawTabButtonProps): ReactElement => (
    <Button
        type="button"
        role="tab"
        id={id}
        aria-selected={selected}
        aria-controls={panelId}
        tabIndex={tabStop ? 0 : -1}
        hidden={hidden}
        variant="bare"
        size="bare"
        className={cn(
            TAB_BOX_CLASS_NAMES[size],
            'focus-visible:daw-forced-focus',
            TAB_HEIGHT_CLASS_NAMES[size],
            placement === 'nested' && NESTED_TAB_CLASS_NAME,
            tabWidthClassName(equalWidth),
            tabClassName,
            item.className,
            tabStateClassName(selected, size, placement),
            selected ? item.activeClassName : undefined,
            // `hidden` as a class too: the tab's own `flex` would otherwise outrank the attribute's display rule.
            hidden && 'hidden'
        )}
        onClick={onSelect}
        onFocus={handleTabFocus}
        onBlur={handleTabBlur}
        onKeyDown={handleTabKeyDown}
        {...tabAttributes(item)}
    >
        <TabContent size={size} placement={placement} selected={selected} item={item} />
    </Button>
);

// WAI-ARIA Tabs pattern with manual activation: arrows, Home and End move focus only, and Enter or
// Space (the button's own click) selects. Selecting a dock or sidebar tab mounts a heavy panel and
// can resize the dock, so arrowing across the strip must not switch panels on every keystroke.
export const DawTabStrip = <TId extends string>({
    label,
    idPrefix,
    items,
    activeId,
    onChange,
    panelId,
    className,
    scrollerClassName,
    tabClassName,
    size = 'regular',
    equalWidth = false,
    placement = 'main',
}: DawTabStripProps<TId>): ReactElement => {
    const scrollRef = useRef<HTMLDivElement>(null);
    const tabStopId = items.some((item) => item.id === activeId) ? activeId : items[0]?.id;
    const itemKey = items.map((item) => item.id).join('\n');
    const { canScrollLeft, canScrollRight } = useScrollEdges(scrollRef, itemKey);
    const fadePx = edgeFadePx(size);
    useRevealSelectedTab(scrollRef, activeId, itemKey, fadePx);
    const tabHandlers = useTabHandlers(scrollRef, itemKey, fadePx);

    return (
        <div className={cn('min-w-0', className)}>
            <div
                className={cn(
                    'relative',
                    size === 'panel' && 'border-b border-shadow-edge shadow-[0_1px_0_var(--color-edge-sheet)]',
                    // Round the scroller and not on it, whose fade over hidden tabs would take the line too.
                    placement === 'nested' && NESTED_GROUP_CLASS_NAME
                )}
            >
                <div
                    ref={scrollRef}
                    role="tablist"
                    aria-label={label}
                    style={edgeMaskStyle({ canScrollLeft, canScrollRight }, fadePx)}
                    className={cn(
                        // Important, because main.css styles every scrollbar outside the layers, over any plain utility.
                        'flex gap-0.5 overflow-x-auto scrollbar-none!',
                        // A frame with an inner edge of its own says how far in the end tabs stand.
                        size === 'panel' && 'px-[var(--daw-tab-strip-side-padding,8px)]',
                        scrollPaddingClassName(size),
                        placement === 'nested' && 'gap-0',
                        scrollerClassName
                    )}
                >
                    {items.map((item) => (
                        <DawTabButton
                            key={item.id}
                            {...tabHandlers}
                            item={item}
                            id={getDawTabId(idPrefix, item.id)}
                            panelId={panelId}
                            selected={item.id === activeId}
                            tabStop={item.id === tabStopId}
                            size={size}
                            placement={placement}
                            equalWidth={equalWidth}
                            tabClassName={tabClassName}
                            onSelect={() => onChange(item.id)}
                        />
                    ))}
                </div>

                <ScrollEdgeButton direction="left" visible={canScrollLeft} scrollRef={scrollRef} fadePx={fadePx} />
                <ScrollEdgeButton direction="right" visible={canScrollRight} scrollRef={scrollRef} fadePx={fadePx} />
            </div>
        </div>
    );
};
