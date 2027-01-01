/**
 * ScratchPadView — collapsible arrangement scratch pad.
 *
 * A Studio One–style alternative arrangement workspace displayed below
 * the main timeline. Users can capture the current arrangement, reorder
 * sections freely, and commit back when ready.
 *
 * Shares ArrangementBar's context menus and section colours.
 */

import { type ReactElement, type MouseEvent, type KeyboardEvent, useState, useRef, useEffect } from 'react';

import { Copy, ArrowUpFromLine, Trash2, ChevronDown, ChevronUp, X } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchRow } from '#/components/daw/DawSwatchRow';
import { SIGNAL_SECTION_TINT_CLASS, signalColorStyle } from '#/components/daw/signalTintStyle';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { scratchPadStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';
import { FILLED_SHAPE_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { getScratchPadRenderedHeight, SCRATCH_PAD_COLLAPSED_HEIGHT } from './scratchPadHeight';

type ScratchPadSectionView = {
    id: string;
    name: string;
    startBeat: number;
    endBeat: number;
    color: string;
    order: number;
};

type ScratchPadViewState = {
    sections: ScratchPadSectionView[];
};

const defaultState: ScratchPadViewState = { sections: [] };

const SECTION_SWATCHES = [
    { value: 'oklch(0.40 0.08 260)', label: 'Set color blue' },
    { value: 'oklch(0.40 0.08 150)', label: 'Set color sage' },
    { value: 'oklch(0.40 0.08 30)', label: 'Set color coral' },
    { value: 'oklch(0.40 0.08 330)', label: 'Set color rose' },
    { value: 'oklch(0.40 0.08 200)', label: 'Set color teal' },
    { value: 'oklch(0.40 0.08 80)', label: 'Set color amber' },
];

const paletteColorAt = (index: number): string => {
    const swatch = SECTION_SWATCHES[index % SECTION_SWATCHES.length];
    if (!swatch) {
        throw new Error(`No scratch pad colour for the section at ${String(index)}`);
    }
    return swatch.value;
};

// Unclaimed, either key reaches the window shortcut that deletes the selected timeline clips.
const claimDeleteKey = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.target !== event.currentTarget) {
        return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        event.stopPropagation();
    }
};

const hasLostFocus = (): boolean => {
    const active = document.activeElement;
    return active === null || active === document.body || !active.isConnected;
};

type ContextMenuState = { kind: 'none' } | { kind: 'section'; x: number; y: number; section: ScratchPadSectionView };

type EditingState = { sectionId: string; name: string } | null;

type ScratchPadViewProps = {
    height: number;
    /** Owned by the workspace, so the shell's arrangement floor sees the rendered height. */
    collapsed: boolean;
    onCollapsedChange: (collapsed: boolean) => void;
    onToggle: () => void;
};

export const ScratchPadView = ({
    height,
    collapsed,
    onCollapsedChange,
    onToggle,
}: ScratchPadViewProps): ReactElement => {
    const state = useStore<ScratchPadViewState>(scratchPadStore, defaultState);

    const sections = [...state.sections].sort((alpha, b) => alpha.order - b.order);

    const [contextMenu, setContextMenu] = useState<ContextMenuState>({ kind: 'none' });
    const [editing, setEditing] = useState<EditingState>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const skipRenameBlurRef = useRef(false);
    const captureButtonRef = useRef<HTMLButtonElement>(null);
    const clearButtonRef = useRef<HTMLButtonElement>(null);
    const clearRequestedRef = useRef(false);
    const closeRequestedRef = useRef(false);
    const sectionsAreaRef = useRef<HTMLDivElement>(null);
    const removalRef = useRef<{ sectionId: string; neighbourId: string | undefined } | null>(null);

    const editingSectionId = editing?.sectionId;
    useEffect(() => {
        if (editingSectionId !== undefined && inputRef.current) {
            inputRef.current.focus();
            inputRef.current.select();
        }
    }, [editingSectionId]);

    useEffect(() => {
        if (sections.length > 0) {
            return;
        }
        if (!clearRequestedRef.current) {
            return;
        }
        clearRequestedRef.current = false;
        if (!hasLostFocus()) {
            return;
        }
        captureButtonRef.current?.focus({ preventScroll: true });
    }, [sections.length]);

    // The menu closes before the block goes, and hands focus back to that very block.
    useEffect(() => {
        const removal = removalRef.current;
        if (removal === null || state.sections.some((section) => section.id === removal.sectionId)) {
            return;
        }
        removalRef.current = null;
        if (!hasLostFocus()) {
            return;
        }
        const blocks = sectionsAreaRef.current?.querySelectorAll<HTMLElement>('[data-scratch-pad-section]') ?? [];
        const neighbour = Array.from(blocks).find((block) => block.dataset.scratchPadSection === removal.neighbourId);
        (neighbour ?? captureButtonRef.current)?.focus({ preventScroll: true });
    }, [state.sections]);

    useEffect(() => {
        return () => {
            if (closeRequestedRef.current) {
                focusLandmarkIfUnfocused();
            }
        };
    }, []);

    useContextMenuDismiss(menuRef, () => setContextMenu({ kind: 'none' }));

    const handleContextMenu = (event: MouseEvent, section: ScratchPadSectionView): void => {
        event.preventDefault();
        event.stopPropagation();
        setContextMenu({ kind: 'section', x: event.clientX, y: event.clientY, section });
    };

    const commitRename = (): void => {
        if (!editing) {
            return;
        }
        const trimmed = editing.name.trim();
        if (trimmed) {
            void executeUserAppAction({
                type: 'renameScratchPadSection',
                payload: { sectionId: editing.sectionId, name: trimmed },
            });
        }
        setEditing(null);
    };

    const focusRenamedSection = (): void => {
        inputRef.current?.closest<HTMLElement>('[data-scratch-pad-section]')?.focus({ preventScroll: true });
    };

    const requestClearScratchPad = async (): Promise<void> => {
        const sectionCountBefore = scratchPadStore.value?.sections.length ?? 0;
        clearRequestedRef.current = true;

        try {
            await executeUserAppAction({ type: 'clearScratchPad' });
        } catch (error) {
            logger.error(new Error('Failed to clear the scratch pad', { cause: error }));
        } finally {
            const sectionsCleared = sectionCountBefore > 0 && (scratchPadStore.value?.sections.length ?? 0) === 0;
            if (!sectionsCleared) {
                clearRequestedRef.current = false;
            }
        }
    };

    const requestRemoveSection = async (sectionId: string): Promise<void> => {
        const index = sections.findIndex((section) => section.id === sectionId);
        // A block can leave under its open menu, and then there is no place to move focus from.
        if (index !== -1) {
            const neighbour = sections[index + 1] ?? sections[index - 1];
            removalRef.current = { sectionId, neighbourId: neighbour?.id };
        }

        try {
            await executeUserAppAction({ type: 'removeScratchPadSection', payload: { sectionId } });
        } catch (error) {
            logger.error(new Error('Failed to delete a scratch pad section', { cause: error }));
        } finally {
            if (scratchPadStore.value?.sections.some((section) => section.id === sectionId)) {
                removalRef.current = null;
            }
        }
    };

    const effectiveHeight = getScratchPadRenderedHeight(collapsed, height);

    return (
        <Stack
            className="relative border-t border-border-soft bg-bg-well select-none overflow-hidden"
            style={{ height: effectiveHeight, minHeight: SCRATCH_PAD_COLLAPSED_HEIGHT }}
        >
            {/* ── Header strip ── */}
            <DawHeaderBand
                compact
                className="h-[30px] bg-surface-base py-0"
                title="Scratch Pad"
                titleClassName="whitespace-nowrap"
                actions={
                    <Row gap={1.5}>
                        {/* Capture current arrangement */}
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <Button
                                    ref={captureButtonRef}
                                    variant="default"
                                    size="sm"
                                    type="button"
                                    onClick={() => void executeUserAppAction({ type: 'captureScratchPad' })}
                                    onKeyDown={claimDeleteKey}
                                >
                                    <Copy className="size-2.5" />
                                    <span>Capture</span>
                                </Button>
                            </TooltipTrigger>
                            <TooltipContent side="top">Capture current arrangement</TooltipContent>
                        </Tooltip>

                        {/* Commit to arrangement */}
                        {sections.length > 0 ? (
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Button
                                        variant="default"
                                        size="sm"
                                        type="button"
                                        onClick={() => void executeUserAppAction({ type: 'commitScratchPad' })}
                                    >
                                        <ArrowUpFromLine className="size-2.5" />
                                        <span>Apply</span>
                                    </Button>
                                </TooltipTrigger>
                                <TooltipContent side="top">Apply scratch pad to main arrangement</TooltipContent>
                            </Tooltip>
                        ) : null}

                        {/* Clear */}
                        {sections.length > 0 ? (
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Button
                                        ref={clearButtonRef}
                                        variant="ghost"
                                        size="icon-xs"
                                        type="button"
                                        aria-label="Clear scratch pad"
                                        onBlur={() => {
                                            queueMicrotask(() => {
                                                if (
                                                    clearButtonRef.current?.isConnected &&
                                                    document.activeElement !== clearButtonRef.current
                                                ) {
                                                    clearRequestedRef.current = false;
                                                }
                                            });
                                        }}
                                        onClick={() => {
                                            void requestClearScratchPad();
                                        }}
                                    >
                                        <Trash2 />
                                    </Button>
                                </TooltipTrigger>
                                <TooltipContent side="top">Clear scratch pad</TooltipContent>
                            </Tooltip>
                        ) : null}

                        {/* Collapse toggle */}
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            type="button"
                            aria-label={collapsed ? 'Expand scratch pad' : 'Collapse scratch pad'}
                            onClick={() => onCollapsedChange(!collapsed)}
                        >
                            {collapsed ? <ChevronUp /> : <ChevronDown />}
                        </Button>

                        {/* Close */}
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            type="button"
                            aria-label="Close scratch pad"
                            onClick={() => {
                                closeRequestedRef.current = true;
                                onToggle();
                            }}
                        >
                            <X />
                        </Button>
                    </Row>
                }
            />
            {/* ── Sections area ── */}
            {!collapsed ? (
                <div ref={sectionsAreaRef} className="flex-1 overflow-x-auto overflow-y-hidden px-2 py-1.5">
                    {sections.length === 0 ? (
                        <Row justify="center" className="h-full">
                            <DawInlineHint className="text-[11px] text-text-tertiary">
                                Click "Capture" to snapshot the current arrangement
                            </DawInlineHint>
                        </Row>
                    ) : (
                        <Row align="stretch" gap={1} className="h-full">
                            {sections.map((section, index) => {
                                const paletteColor = paletteColorAt(index);
                                const color =
                                    section.color && section.color !== 'oklch(0.5 0.1 260)'
                                        ? section.color
                                        : paletteColor;
                                const isEditing = editing?.sectionId === section.id;
                                const duration = section.endBeat - section.startBeat;

                                return (
                                    <Stack
                                        key={section.id}
                                        tabIndex={-1}
                                        data-scratch-pad-section={section.id}
                                        justify="center"
                                        className={cn(
                                            'relative min-w-[64px] cursor-default px-2 py-1',
                                            SIGNAL_SECTION_TINT_CLASS,
                                            FILLED_SHAPE_EDGE_CLASS_NAME
                                        )}
                                        style={{
                                            ...signalColorStyle(color),
                                            flex: `${duration} 0 0`,
                                        }}
                                        onKeyDown={claimDeleteKey}
                                        onContextMenu={(event) => handleContextMenu(event, section)}
                                        onDoubleClick={() => {
                                            if (!isEditing) {
                                                skipRenameBlurRef.current = false;
                                                setEditing({ sectionId: section.id, name: section.name });
                                            }
                                        }}
                                        title={`${section.name} — ${duration} beats`}
                                    >
                                        {isEditing ? (
                                            <DawCompactInput
                                                ref={inputRef}
                                                size="micro"
                                                variant="inline"
                                                className="w-full px-0 text-[11px] font-medium text-current"
                                                value={editing.name}
                                                onChange={(event) =>
                                                    setEditing({ ...editing, name: event.target.value })
                                                }
                                                onBlur={() => {
                                                    if (!skipRenameBlurRef.current) {
                                                        commitRename();
                                                    }
                                                }}
                                                onKeyDown={(event) => {
                                                    if (event.nativeEvent.isComposing) {
                                                        return;
                                                    }
                                                    if (event.key === 'Enter') {
                                                        skipRenameBlurRef.current = true;
                                                        focusRenamedSection();
                                                        commitRename();
                                                    }
                                                    if (event.key === 'Escape') {
                                                        skipRenameBlurRef.current = true;
                                                        focusRenamedSection();
                                                        setEditing(null);
                                                    }
                                                }}
                                            />
                                        ) : (
                                            <span className="text-[11px] font-medium truncate">{section.name}</span>
                                        )}
                                        <span className="text-[11px] mt-0.5 whitespace-nowrap">{duration} beats</span>
                                    </Stack>
                                );
                            })}
                        </Row>
                    )}
                </div>
            ) : null}
            {/* ── Context menu ── */}
            {contextMenu.kind === 'section' ? (
                <DawContextMenuSurface
                    ref={menuRef}
                    x={contextMenu.x}
                    y={contextMenu.y}
                    xClampOffset={180}
                    yClampOffset={240}
                    onClose={() => setContextMenu({ kind: 'none' })}
                    onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                    }}
                    className="min-w-[140px] p-1"
                    role="menu"
                >
                    <DawMenuButton
                        onClick={() => {
                            skipRenameBlurRef.current = false;
                            setEditing({ sectionId: contextMenu.section.id, name: contextMenu.section.name });
                            setContextMenu({ kind: 'none' });
                        }}
                    >
                        Rename…
                    </DawMenuButton>
                    <DawMenuMutedRow>Color</DawMenuMutedRow>
                    <div className="pl-[26px] pr-2 pt-1 pb-1.5">
                        <DawSwatchRow
                            colors={SECTION_SWATCHES}
                            value={contextMenu.section.color}
                            onChange={(color) => {
                                void executeUserAppAction({
                                    type: 'setScratchPadSectionColor',
                                    payload: { sectionId: contextMenu.section.id, color },
                                });
                                setContextMenu({ kind: 'none' });
                            }}
                        />
                    </div>
                    <DawMenuSeparator />
                    <DawMenuButton
                        disabled={contextMenu.section.order === 0}
                        onClick={() => {
                            void executeUserAppAction({
                                type: 'reorderScratchPadSection',
                                payload: { sectionId: contextMenu.section.id, direction: 'left' },
                            });
                            setContextMenu({ kind: 'none' });
                        }}
                    >
                        Move Left
                    </DawMenuButton>
                    <DawMenuButton
                        disabled={contextMenu.section.order === sections.length - 1}
                        onClick={() => {
                            void executeUserAppAction({
                                type: 'reorderScratchPadSection',
                                payload: { sectionId: contextMenu.section.id, direction: 'right' },
                            });
                            setContextMenu({ kind: 'none' });
                        }}
                    >
                        Move Right
                    </DawMenuButton>
                    <DawMenuSeparator />
                    <DawMenuButton
                        tone="danger"
                        onClick={() => {
                            void requestRemoveSection(contextMenu.section.id);
                            setContextMenu({ kind: 'none' });
                        }}
                    >
                        Delete
                    </DawMenuButton>
                </DawContextMenuSurface>
            ) : null}
        </Stack>
    );
};
