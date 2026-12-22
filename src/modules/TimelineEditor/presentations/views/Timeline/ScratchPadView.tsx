/**
 * ScratchPadView — collapsible arrangement scratch pad.
 *
 * A Studio One–style alternative arrangement workspace displayed below
 * the main timeline. Users can capture the current arrangement, reorder
 * sections freely, and commit back when ready.
 *
 * Shares the section look of ArrangementBar (a coloured line over a faint tint)
 * and its context menus.
 */

import { type ReactElement, type MouseEvent, useState, useRef, useEffect } from 'react';

import { Copy, ArrowUpFromLine, Trash2, ChevronDown, ChevronUp, GripHorizontal } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { scratchPadStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';
import { SIGNAL_TINT_CLASS, SIGNAL_TOP_LINE_CLASS, signalColorStyle } from '#/utils/UI/signalTintStyle';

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

const SECTION_COLORS = [
    'oklch(0.40 0.08 260)',
    'oklch(0.40 0.08 150)',
    'oklch(0.40 0.08 30)',
    'oklch(0.40 0.08 330)',
    'oklch(0.40 0.08 200)',
    'oklch(0.40 0.08 80)',
];

/** The header's actions are quiet keys set into the panel; none of them is the primary action. */
const SCRATCH_PAD_KEY_CLASS =
    'daw-inset-surface flex items-center justify-center rounded-sm text-[11px] text-text-secondary hover:text-text-primary transition-colors';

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

    useEffect(() => {
        if (editing && inputRef.current) {
            inputRef.current.focus();
            inputRef.current.select();
        }
    }, [editing]);

    useEffect(() => {
        if (contextMenu.kind === 'none') {
            return () => {};
        }
        const handleClick = (event: globalThis.MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
                setContextMenu({ kind: 'none' });
            }
        };
        window.addEventListener('mousedown', handleClick);
        return () => window.removeEventListener('mousedown', handleClick);
    }, [contextMenu.kind]);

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

    const effectiveHeight = getScratchPadRenderedHeight(collapsed, height);

    return (
        <Stack
            className="relative border-t border-border-soft bg-bg-well select-none overflow-hidden"
            style={{ height: effectiveHeight, minHeight: SCRATCH_PAD_COLLAPSED_HEIGHT }}
        >
            {/* ── Header strip ── */}
            <Row gap={1.5} shrink={false} className="px-2 h-[30px] bg-surface-base border-b border-border-soft">
                <GripHorizontal className="size-3 text-text-tertiary" aria-hidden="true" />
                <span className="text-[11px] font-medium text-text-tertiary uppercase tracking-wider whitespace-nowrap">
                    Scratch Pad
                </span>
                <div className="flex-1" />

                {/* Capture current arrangement */}
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="bare"
                            size="bare"
                            type="button"
                            className={cn(SCRATCH_PAD_KEY_CLASS, 'h-5 px-1.5 gap-1')}
                            onClick={() => void executeUserAppAction({ type: 'captureScratchPad' })}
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
                                variant="bare"
                                size="bare"
                                type="button"
                                className={cn(SCRATCH_PAD_KEY_CLASS, 'h-5 px-1.5 gap-1')}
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
                                variant="bare"
                                size="bare"
                                type="button"
                                className={cn(SCRATCH_PAD_KEY_CLASS, 'size-5 hover:text-destructive')}
                                aria-label="Clear scratch pad"
                                onClick={() => void executeUserAppAction({ type: 'clearScratchPad' })}
                            >
                                <Trash2 className="size-2.5" />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="top">Clear scratch pad</TooltipContent>
                    </Tooltip>
                ) : null}

                {/* Collapse toggle */}
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="size-5 rounded-sm flex items-center justify-center text-text-tertiary hover:text-text-primary hover:bg-surface-raised transition-colors"
                    aria-label={collapsed ? 'Expand scratch pad' : 'Collapse scratch pad'}
                    onClick={() => onCollapsedChange(!collapsed)}
                >
                    {collapsed ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
                </Button>

                {/* Close */}
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="size-5 rounded-sm flex items-center justify-center text-text-tertiary hover:text-text-primary hover:bg-surface-raised transition-colors text-[11px] font-medium"
                    aria-label="Close scratch pad"
                    onClick={onToggle}
                >
                    ✕
                </Button>
            </Row>
            {/* ── Sections area ── */}
            {!collapsed ? (
                <div className="flex-1 overflow-x-auto overflow-y-hidden px-2 py-1.5">
                    {sections.length === 0 ? (
                        <Row justify="center" className="h-full">
                            <DawInlineHint className="text-[11px] text-text-tertiary">
                                Click "Capture" to snapshot the current arrangement · Drag to reorder
                            </DawInlineHint>
                        </Row>
                    ) : (
                        <Row align="stretch" gap={1} className="h-full">
                            {sections.map((section, index) => {
                                const color =
                                    section.color && section.color !== 'oklch(0.5 0.1 260)'
                                        ? section.color
                                        : SECTION_COLORS[index % SECTION_COLORS.length]!;
                                const isEditing = editing?.sectionId === section.id;
                                const duration = section.endBeat - section.startBeat;

                                return (
                                    <Stack
                                        key={section.id}
                                        justify="center"
                                        className={cn(
                                            'relative rounded-micro cursor-default',
                                            'hover:brightness-110 transition-all',
                                            'min-w-[64px] px-2 py-1',
                                            SIGNAL_TINT_CLASS,
                                            SIGNAL_TOP_LINE_CLASS
                                        )}
                                        style={{
                                            ...signalColorStyle(color),
                                            flex: `${duration} 0 0`,
                                        }}
                                        onContextMenu={(event) => handleContextMenu(event, section)}
                                        onDoubleClick={() => setEditing({ sectionId: section.id, name: section.name })}
                                        title={`${section.name} — ${duration} beats`}
                                    >
                                        {isEditing ? (
                                            <DawCompactInput
                                                ref={inputRef}
                                                size="micro"
                                                className="w-full border-0 bg-transparent px-0 text-[11px] font-medium text-current shadow-none focus-visible:ring-0"
                                                value={editing.name}
                                                onChange={(event) =>
                                                    setEditing({ ...editing, name: event.target.value })
                                                }
                                                onBlur={commitRename}
                                                onKeyDown={(event) => {
                                                    if (event.nativeEvent.isComposing) {
                                                        return;
                                                    }
                                                    if (event.key === 'Enter') {
                                                        commitRename();
                                                    }
                                                    if (event.key === 'Escape') {
                                                        setEditing(null);
                                                    }
                                                }}
                                            />
                                        ) : (
                                            <span className="text-[11px] font-medium truncate">{section.name}</span>
                                        )}
                                        <span className="text-[11px] text-text-secondary mt-0.5 whitespace-nowrap">
                                            {duration} beats
                                        </span>
                                    </Stack>
                                );
                            })}
                        </Row>
                    )}
                </div>
            ) : null}
            {/* ── Context menu ── */}
            {contextMenu.kind === 'section' ? (
                <div
                    ref={menuRef}
                    className="daw-floating-surface fixed z-50 min-w-[140px] rounded-md p-1"
                    style={{ left: contextMenu.x, top: contextMenu.y }}
                    role="menu"
                >
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="flex w-full items-center rounded-sm px-2 py-1.5 text-xs text-popover-foreground hover:bg-accent hover:text-accent-foreground"
                        onClick={() => {
                            setEditing({ sectionId: contextMenu.section.id, name: contextMenu.section.name });
                            setContextMenu({ kind: 'none' });
                        }}
                    >
                        Rename
                    </Button>
                    <DawMenuMutedRow className="px-2">Color</DawMenuMutedRow>
                    <Row align="stretch" gap={1} className="px-2 pb-1">
                        {SECTION_COLORS.map((context) => (
                            <DawSwatchButton
                                key={context}
                                color={context}
                                active={contextMenu.section.color === context}
                                onClick={() => {
                                    void executeUserAppAction({
                                        type: 'setScratchPadSectionColor',
                                        payload: { sectionId: contextMenu.section.id, color: context },
                                    });
                                    setContextMenu({ kind: 'none' });
                                }}
                                aria-label={`Set color ${context}`}
                            />
                        ))}
                    </Row>
                    <DawMenuSeparator className="my-0.5 border-border/50" />
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="flex w-full items-center rounded-sm px-2 py-1.5 text-xs text-popover-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-30 disabled:pointer-events-none"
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
                    </Button>
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="flex w-full items-center rounded-sm px-2 py-1.5 text-xs text-popover-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-30 disabled:pointer-events-none"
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
                    </Button>
                    <DawMenuSeparator className="my-0.5 border-border/50" />
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="flex w-full items-center rounded-sm px-2 py-1.5 text-xs text-destructive hover:bg-destructive/10"
                        onClick={() => {
                            void executeUserAppAction({
                                type: 'removeScratchPadSection',
                                payload: { sectionId: contextMenu.section.id },
                            });
                            setContextMenu({ kind: 'none' });
                        }}
                    >
                        Delete
                    </Button>
                </div>
            ) : null}
        </Stack>
    );
};
