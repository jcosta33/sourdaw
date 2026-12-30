import { type ReactElement, useState, useEffect, useRef } from 'react';

import { X } from 'lucide-react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawKeycap } from '#/components/daw/DawKeycap';
import { DawUtilityPanel } from '#/components/daw/DawUtilityPanel';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useModalSurface } from '#/components/ui/useModalSurface';

import { type EditingTool, NUMBER_TOOL_SHORTCUTS, TOOL_SHORTCUTS } from '../../models/EditingTool';

export type ShortcutRow = { keys: string; description: string };

type ShortcutGroup = {
    title: string;
    shortcuts: ShortcutRow[];
};

const TOOL_DESCRIPTIONS: Record<EditingTool, string> = {
    select: 'Select tool',
    cut: 'Cut / Split tool',
    draw: 'Draw tool',
    automation: 'Automation tool',
    stretch: 'Stretch tool',
    marquee: 'Marquee tool',
};

// Rows come from the default tool key maps `handleKeydown` reads, so a default
// tool key cannot drift from this help. A user remap of a store shortcut onto a
// tool letter is matched before the tool lookup and is not reflected here.
const toolRows = (shortcuts: Record<string, EditingTool>): ShortcutRow[] =>
    Object.entries(shortcuts).map(([key, tool]) => ({ keys: key.toUpperCase(), description: TOOL_DESCRIPTIONS[tool] }));

const SHORTCUT_GROUPS: ShortcutGroup[] = [
    {
        title: 'Transport',
        shortcuts: [
            { keys: 'Space', description: 'Play / Pause' },
            { keys: 'Escape', description: 'Deselect / Stop' },
            { keys: 'R', description: 'Record' },
            { keys: 'L', description: 'Toggle loop' },
            { keys: 'M', description: 'Toggle metronome' },
            { keys: 'Home', description: 'Go to start' },
            { keys: 'End', description: 'Go to end' },
        ],
    },
    { title: 'Tools (letter)', shortcuts: toolRows(TOOL_SHORTCUTS) },
    { title: 'Tools (number)', shortcuts: toolRows(NUMBER_TOOL_SHORTCUTS) },
    {
        title: 'Editing',
        shortcuts: [
            { keys: '⌘ Z', description: 'Undo' },
            { keys: '⌘ ⇧ Z', description: 'Redo' },
            { keys: '⌘ C', description: 'Copy clip' },
            { keys: '⌘ X', description: 'Cut clip' },
            { keys: '⌘ V', description: 'Paste clip' },
            { keys: '⌘ D', description: 'Duplicate clip' },
            { keys: '⌥ D', description: 'Duplicate to next bar' },
            { keys: '⌘ A', description: 'Select all clips' },
            { keys: 'Del', description: 'Delete selected' },
        ],
    },
    {
        title: 'Navigation',
        shortcuts: [
            { keys: '⌘ K', description: 'Command palette' },
            { keys: ']', description: 'Next marker or section' },
            { keys: '[', description: 'Previous marker or section' },
            { keys: 'Tab', description: 'Toggle arrange / clip' },
            { keys: '?', description: 'This shortcut sheet' },
        ],
    },
    {
        title: 'View / Zoom',
        shortcuts: [
            { keys: '= / +', description: 'Zoom in' },
            { keys: '-', description: 'Zoom out' },
            { keys: 'f', description: 'Zoom to fit' },
            { keys: '⇧ F', description: 'Zoom to selection' },
            { keys: '⇧ L', description: 'Scroll to playhead' },
            { keys: '⌘ ⇧ =', description: 'Zoom track heights in' },
            { keys: '⌘ ⇧ -', description: 'Zoom track heights out' },
        ],
    },
    {
        title: 'Tracks',
        shortcuts: [
            { keys: 'N', description: 'New MIDI track' },
            { keys: '⇧ N', description: 'New audio track' },
            { keys: '⌘ ⇧ D', description: 'Duplicate track' },
            { keys: '⌥ S', description: 'Clear all solos' },
        ],
    },
    {
        title: 'Project',
        shortcuts: [
            { keys: '⌘ S', description: 'Save project' },
            { keys: '⌘ ⇧ E', description: 'Export audio' },
            { keys: '⌘ ,', description: 'Preferences' },
        ],
    },
    {
        title: 'Loop Station (arm first)',
        shortcuts: [
            { keys: '1 … 8', description: 'Play row 1, tracks 1–8' },
            { keys: 'Q … I', description: 'Play row 2, tracks 1–8' },
            { keys: 'A … K', description: 'Play row 3, tracks 1–8' },
            { keys: 'Z … ,', description: 'Play row 4, tracks 1–8' },
            { keys: '⇧ pad', description: 'Record / re-record slot' },
            { keys: 'Esc', description: 'Stop all loop slots' },
        ],
    },
];

type ShortcutCheatSheetProps = {
    /**
     * Rows for bindings the shortcut store owns (and the user can remap). The sheet
     * is a leaf and may not read that store, so the view that mounts it derives the
     * rows and they are listed under View / Zoom.
     */
    storeShortcuts?: ShortcutRow[];
    /**
     * Notified whenever the sheet opens or closes. The sheet declares
     * `aria-modal="true"`, which tells assistive tech the rest of the app does not
     * exist; AppShell marks the shell root `inert` so that holds for the tab order
     * and the accessibility tree. Without it, Tab walks straight out of the dialog
     * into controls the virtual buffer says are not there.
     *
     * `inert` does not reach the global shortcut layer, which is a `window` listener
     * gated on focus target rather than on DOM containment
     * (`CommandInterface/.../keyboardShortcutsContract.ts`). With this sheet open,
     * Space still toggles transport and ⌘S still saves. That predates this component
     * reporting its state and is deliberately out of scope here: gating it needs the
     * open state in a store the CommandInterface module can read.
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
}: ShortcutCheatSheetProps = {}): ReactElement | null => {
    const [open, setOpen] = useState(false);
    const panelRef = useRef<HTMLDivElement>(null);
    const returnFocusRef = useRef<HTMLElement | null>(null);
    useModalSurface(open);

    const setOpenAndReport = (next: boolean): void => {
        setOpen(next);
        onOpenChange?.(next);
    };

    // Focus has to move into the dialog, or a screen reader is never told it
    // opened and Tab continues from wherever the user already was. On close it
    // goes back where it came from, because the shell root is `inert` while the
    // sheet is up and a blurred-to-body focus would strand a keyboard user.
    useEffect(() => {
        if (!open) {
            return undefined;
        }

        const activeElement = document.activeElement;
        returnFocusRef.current = activeElement instanceof HTMLElement ? activeElement : null;
        panelRef.current?.focus();

        return () => {
            returnFocusRef.current?.focus();
            returnFocusRef.current = null;
        };
    }, [open]);

    useEffect(() => {
        const handler = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement;
            if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) {
                return;
            }
            if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
                if (disabled && !open) {
                    return;
                }
                event.preventDefault();
                setOpenAndReport(!open);
            }
            if (event.key === 'Escape' && open) {
                setOpenAndReport(false);
            }
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [open, onOpenChange, disabled]);

    if (!open) {
        return null;
    }

    const groups = SHORTCUT_GROUPS.map((group) =>
        group.title === 'View / Zoom' ? { ...group, shortcuts: [...group.shortcuts, ...storeShortcuts] } : group
    );

    return (
        <Row
            justify="center"
            className="fixed inset-0 z-50 bg-bg-scrim/90 px-4 backdrop-blur-[2px]"
            onClick={() => setOpenAndReport(false)}
        >
            <DawUtilityPanel
                ref={panelRef}
                tabIndex={-1}
                className="w-[560px] max-h-[80vh] outline-none"
                onClick={(event) => event.stopPropagation()}
                role="dialog"
                aria-label="Keyboard shortcuts"
                aria-modal="true"
            >
                <DawHeaderBand
                    className="px-4 py-3"
                    title="Keyboard Shortcuts"
                    titleClassName="text-[11px] text-foreground"
                    actions={
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            onClick={() => setOpenAndReport(false)}
                            aria-label="Close"
                        >
                            <X className="size-4" />
                        </Button>
                    }
                />

                <Grid cols={2} gap={6} className="overflow-y-auto px-4 py-4">
                    {groups.map((group) => (
                        <div key={group.title}>
                            <h3 className="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-2">
                                {group.title}
                            </h3>
                            <Stack gap={1.5}>
                                {group.shortcuts.map((state) => (
                                    <Row justify="between" gap={2} key={state.keys}>
                                        <span className="text-xs text-foreground">{state.description}</span>
                                        <Row align="stretch" gap={0.5}>
                                            {state.keys.split(' ').map((kIndex, index) => (
                                                <DawKeycap key={`${state.keys}-${index}`} compact>
                                                    {kIndex}
                                                </DawKeycap>
                                            ))}
                                        </Row>
                                    </Row>
                                ))}
                            </Stack>
                        </div>
                    ))}
                </Grid>

                <p className="px-4 py-3 text-center text-[10px] text-muted-foreground">
                    Press{' '}
                    <DawKeycap compact className="px-1">
                        ?
                    </DawKeycap>{' '}
                    to toggle this sheet
                </p>
            </DawUtilityPanel>
        </Row>
    );
};
