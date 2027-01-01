import { type ReactElement, useEffect, useRef, useState } from 'react';

import { X } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '#/components/ui/dialog';
import { useModalSurface } from '#/components/ui/useModalSurface';
import { cn } from '#/utils/Styles/cn';
import { LIFTED_SURFACE_CLASS_NAME } from '#/utils/UI/liftedSurface';

import { EDITING_TOOLS, type EditingTool, NUMBER_TOOL_SHORTCUTS, TOOL_SHORTCUTS } from '../../models/EditingTool';

export type ShortcutRow = { keys: string; description: string };

type ShortcutSection = {
    title: string;
    rows: ShortcutRow[];
    normalKeyTracking?: boolean;
};

type ToolRow = {
    tool: EditingTool;
    letters: string;
    number: string;
    name: string;
};

const TOOL_NAMES: Record<EditingTool, string> = {
    select: 'Select',
    cut: 'Cut',
    draw: 'Draw',
    automation: 'Automation',
    stretch: 'Stretch',
    marquee: 'Marquee',
};

const TOOL_ICON_PATHS: Record<EditingTool, string> = {
    select: 'M9.3 9.5H12.4L4.5 2.5V12.8L6.7 10.7M7.6 9.6 9.4 13.8',
    cut: 'M5.6 5.5 13.6 12.4M5.6 10.5 13.6 3.6M2.4 4.2a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0-3.8 0M2.4 11.8a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0-3.8 0',
    draw: 'M5.6 12.4 2.8 13.2 3.6 10.4 10.9 3.1 12.9 5.1 7.2 10.8',
    automation: 'M1.8 12.6 4.9 7.3M4.2 5.9a1.6 1.6 0 1 0 3.2 0a1.6 1.6 0 1 0-3.2 0M7 7.1 9.6 9.7 14.2 3.4',
    stretch: 'M2.4 8H13.6M5 5.1 2.1 8 5 10.9M11 5.1 13.9 8 11 10.9',
    marquee: 'M5.5 2.5H2.5V5.5M10.5 2.5H13.5V5.5M13.5 10.5V13.5H10.5M5.5 13.5H2.5V10.5',
};

const LOOP_STATION_PADS = '12345678QWERTYUIASDFGHJKZXCVBNM,'.split('');

const TRANSPORT_SECTION: ShortcutSection = {
    title: 'Transport',
    rows: [
        { keys: 'Space', description: 'Play or pause' },
        { keys: 'Esc', description: 'Deselect or stop' },
        { keys: 'R', description: 'Record' },
        { keys: 'L', description: 'Loop on or off' },
        { keys: 'M', description: 'Metronome on or off' },
        { keys: 'Home', description: 'Go to start' },
        { keys: 'End', description: 'Go to end' },
    ],
};

const TRACKS_SECTION: ShortcutSection = {
    title: 'Tracks',
    rows: [
        { keys: 'N', description: 'New MIDI track' },
        { keys: '⇧N', description: 'New audio track' },
        { keys: '⌘⇧D', description: 'Duplicate track' },
        { keys: '⌥S', description: 'Clear all solos' },
    ],
};

const GETTING_AROUND_SECTION: ShortcutSection = {
    title: 'Getting around',
    rows: [
        { keys: '⌘K', description: 'Command search' },
        { keys: ']', description: 'Next marker' },
        { keys: '[', description: 'Previous marker' },
        { keys: 'Tab', description: 'Arrange or clip view' },
        { keys: '?', description: 'This overview' },
    ],
};

const CLIPS_SECTION: ShortcutSection = {
    title: 'Clips',
    rows: [
        { keys: '⌘C', description: 'Copy clip' },
        { keys: '⌘X', description: 'Cut clip' },
        { keys: '⌘V', description: 'Paste clip' },
        { keys: '⌘D', description: 'Duplicate clip' },
        { keys: '⌥D', description: 'Duplicate to next bar' },
        { keys: '⌘A', description: 'Select all clips' },
        { keys: 'Del', description: 'Delete selected' },
    ],
};

const PROJECT_SECTION: ShortcutSection = {
    title: 'Project',
    rows: [
        { keys: '⌘S', description: 'Save project' },
        { keys: '⌘⇧E', description: 'Export audio' },
        { keys: '⌘,', description: 'Preferences' },
    ],
};

const VIEW_AND_ZOOM_SECTION: ShortcutSection = {
    title: 'View and zoom',
    rows: [
        { keys: '= / +', description: 'Zoom in' },
        { keys: '−', description: 'Zoom out' },
        { keys: 'F', description: 'Zoom to fit' },
        { keys: '⇧F', description: 'Zoom to selection' },
        { keys: '⇧L', description: 'Scroll to playhead' },
        { keys: '⌘⇧=', description: 'Taller tracks' },
        { keys: '⌘⇧−', description: 'Shorter tracks' },
    ],
};

const LOOP_STATION_SECTION: ShortcutSection = {
    title: 'Loop Station, when armed',
    normalKeyTracking: true,
    rows: [
        { keys: 'A pad', description: 'Play it' },
        { keys: '⇧ pad', description: 'Record or re-record it' },
        { keys: 'Esc', description: 'Stop all loops' },
    ],
};

const UNDO_AND_REDO_SECTION: ShortcutSection = {
    title: 'Undo and redo',
    rows: [
        { keys: '⌘Z', description: 'Undo' },
        { keys: '⌘⇧Z', description: 'Redo' },
        { keys: '⇧F10', description: 'Undo history, on Undo' },
    ],
};

const ROW_ONE_SECTION_CLASS = 'min-[1190px]:row-start-1 min-[1190px]:pb-5';
const ROW_TWO_SECTION_CLASS = 'min-[1190px]:row-start-2 min-[1190px]:pb-0';

const keysForTool = (shortcuts: Record<string, EditingTool>, tool: EditingTool): string[] =>
    Object.entries(shortcuts)
        .filter(([, mapped]) => mapped === tool)
        .map(([key]) => key.toUpperCase());

const buildToolRows = (): ToolRow[] =>
    EDITING_TOOLS.map((tool) => ({
        tool,
        letters: keysForTool(TOOL_SHORTCUTS, tool).join(' / '),
        number: keysForTool(NUMBER_TOOL_SHORTCUTS, tool).join(' / '),
        name: TOOL_NAMES[tool],
    }));

const isEditableTarget = (target: EventTarget | null): boolean =>
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

const isShortcutHelpToggle = (event: KeyboardEvent): boolean =>
    event.key === '?' || (event.key === '/' && event.shiftKey);

function ShortcutListRows({
    rows,
    normalKeyTracking = false,
}: {
    rows: ShortcutRow[];
    normalKeyTracking?: boolean;
}): ReactElement {
    const keyClassName = normalKeyTracking
        ? 'tracking-normal whitespace-nowrap text-text-primary'
        : 'tracking-[0.05em] whitespace-nowrap text-text-primary';

    return (
        <ul>
            {rows.map((row) => (
                <li
                    key={`${row.keys}-${row.description}`}
                    className="grid h-[23px] grid-cols-[54px_1fr] items-center text-xs leading-4 text-text-secondary"
                >
                    <span className={keyClassName}>{row.keys}</span>
                    <span>{row.description}</span>
                </li>
            ))}
        </ul>
    );
}

function ShortcutListSection({
    section,
    className,
}: {
    section: ShortcutSection;
    className: string;
}): ReactElement {
    return (
        <section className={className}>
            <h2 className="h-7 text-sm leading-5 text-text-primary">{section.title}</h2>
            <ShortcutListRows rows={section.rows} normalKeyTracking={section.normalKeyTracking} />
        </section>
    );
}

function ToolsSection(): ReactElement {
    const rows = buildToolRows();

    return (
        <section className={ROW_ONE_SECTION_CLASS}>
            <h2 className="h-7 text-sm leading-5 text-text-primary">Tools</h2>
            <ul>
                {rows.map((row) => (
                    <li
                        key={row.tool}
                        className="grid h-[23px] grid-cols-[34px_20px_24px_1fr] items-center text-xs leading-4 text-text-secondary"
                    >
                        <span className="whitespace-nowrap text-text-primary">{row.letters}</span>
                        <span className="whitespace-nowrap text-text-primary">{row.number}</span>
                        <svg
                            viewBox="0 0 16 16"
                            className="block size-4 shrink-0 fill-none stroke-current text-text-tertiary"
                            strokeWidth={1.2}
                            strokeLinejoin="round"
                            aria-hidden="true"
                        >
                            <path d={TOOL_ICON_PATHS[row.tool]} />
                        </svg>
                        <span>{row.name}</span>
                    </li>
                ))}
            </ul>
        </section>
    );
}

function LoopStationSection(): ReactElement {
    return (
        <section className={ROW_ONE_SECTION_CLASS}>
            <h2 className="h-7 text-sm leading-5 text-text-primary">{LOOP_STATION_SECTION.title}</h2>
            <div
                className="mt-px mb-1.5 grid grid-cols-[repeat(8,23px)] gap-0.5 text-xs leading-4"
                role="img"
                aria-label="Keys 1 to 8, Q to I, A to K and Z to comma play tracks 1 to 8 of rows 1 to 4"
            >
                {LOOP_STATION_PADS.map((padKey) => (
                    <span
                        key={padKey}
                        className="grid h-[23px] place-items-center rounded-[3px] text-text-primary shadow-[inset_0_0_0_1px_var(--color-border-soft)]"
                    >
                        {padKey}
                    </span>
                ))}
            </div>
            <ShortcutListRows rows={LOOP_STATION_SECTION.rows} normalKeyTracking />
        </section>
    );
}

function ShortcutGrid({ storeShortcuts }: { storeShortcuts: ShortcutRow[] }): ReactElement {
    const automationSection: ShortcutSection = { title: 'Automation', rows: storeShortcuts };

    return (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-x-5 gap-y-5 overflow-y-auto px-6 pt-[2px] pb-[26px] min-[760px]:grid-cols-3 min-[1190px]:grid-cols-[repeat(5,204px)] min-[1190px]:gap-y-0">
            <div className="flex flex-col gap-5 min-[1190px]:contents">
                <ShortcutListSection section={TRANSPORT_SECTION} className={ROW_ONE_SECTION_CLASS} />
                <ShortcutListSection section={TRACKS_SECTION} className={ROW_TWO_SECTION_CLASS} />
            </div>
            <div className="flex flex-col gap-5 min-[1190px]:contents">
                <ToolsSection />
                <ShortcutListSection section={GETTING_AROUND_SECTION} className={ROW_TWO_SECTION_CLASS} />
            </div>
            <div className="flex flex-col gap-5 min-[1190px]:contents">
                <ShortcutListSection section={CLIPS_SECTION} className={ROW_ONE_SECTION_CLASS} />
                <ShortcutListSection section={PROJECT_SECTION} className={ROW_TWO_SECTION_CLASS} />
            </div>
            <div className="flex flex-col gap-5 min-[1190px]:contents">
                <ShortcutListSection section={VIEW_AND_ZOOM_SECTION} className={ROW_ONE_SECTION_CLASS} />
                <ShortcutListSection section={automationSection} className={ROW_TWO_SECTION_CLASS} />
            </div>
            <div className="flex flex-col gap-5 min-[1190px]:contents">
                <LoopStationSection />
                <ShortcutListSection section={UNDO_AND_REDO_SECTION} className={ROW_TWO_SECTION_CLASS} />
            </div>
        </div>
    );
}

type ShortcutCheatSheetProps = {
    /**
     * Rows for bindings the shortcut store owns (and the user can remap). The sheet
     * is a leaf and may not read that store, so the view that mounts it derives the
     * rows and they are listed under Automation.
     */
    storeShortcuts?: ShortcutRow[];
    /**
     * Notified whenever the sheet opens or closes. The sheet declares
     * `aria-modal="true"`, which tells assistive tech the rest of the app does not
     * exist; AppShell marks the shell root `inert` so that holds for the tab order
     * and the accessibility tree.
     *
     * This component is a leaf `presentations/components/`: it may not read workspace
     * state or call use cases directly, so it reports upward instead.
     */
    onOpenChange?: (open: boolean) => void;
    /** When true, prevents `?` / `Shift+/` from opening the sheet while still allowing an open sheet to close. */
    disabled?: boolean;
};

export const ShortcutCheatSheet = ({
    onOpenChange,
    storeShortcuts = [],
    disabled = false,
}: ShortcutCheatSheetProps = {}): ReactElement => {
    const [open, setOpen] = useState(false);
    const contentRef = useRef<HTMLDivElement>(null);
    useModalSurface(open);

    const setOpenAndReport = (next: boolean): void => {
        setOpen(next);
        onOpenChange?.(next);
    };

    useEffect(() => {
        const handler = (event: KeyboardEvent): void => {
            if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) {
                return;
            }
            if (isEditableTarget(event.target) || !isShortcutHelpToggle(event)) {
                return;
            }
            if (disabled && !open) {
                return;
            }
            event.preventDefault();
            setOpenAndReport(!open);
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [open, onOpenChange, disabled]);

    return (
        <Dialog open={open} onOpenChange={setOpenAndReport}>
            <DialogContent
                frame="none"
                showCloseButton={false}
                role="dialog"
                aria-modal="true"
                aria-describedby={undefined}
                tabIndex={-1}
                ref={contentRef}
                onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    contentRef.current?.focus();
                }}
                onKeyDown={(event) => {
                    if (event.key === 'Delete' || event.key === 'Backspace') {
                        event.stopPropagation();
                    }
                }}
                className={cn(
                    'flex max-h-[calc(100dvh-2rem)] w-[1148px] max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 tabular-nums select-none sm:max-w-[calc(100vw-2rem)]',
                    LIFTED_SURFACE_CLASS_NAME
                )}
            >
                <header className="flex h-[62px] shrink-0 items-center pt-[3px] pr-4 pl-6">
                    <DialogTitle asChild>
                        <h1 className="flex-1 text-xl leading-[26px] text-text-primary">Keyboard shortcuts</h1>
                    </DialogTitle>
                    <span className="mr-[14px] text-caption leading-[15px] text-text-tertiary">
                        Press ? to open or close
                    </span>
                    <DialogClose asChild>
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            type="button"
                            aria-label="Close"
                            title="Close"
                            className="text-text-tertiary"
                        >
                            <X className="size-3.5" strokeWidth={1.37} aria-hidden="true" />
                        </Button>
                    </DialogClose>
                </header>

                <ShortcutGrid storeShortcuts={storeShortcuts} />
            </DialogContent>
        </Dialog>
    );
};
