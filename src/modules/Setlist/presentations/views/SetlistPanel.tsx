import { type ReactElement, type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';

import {
    Plus,
    Trash2,
    ChevronUp,
    ChevronDown,
    SkipBack,
    SkipForward,
    Play,
    Timer,
    Repeat,
    GripVertical,
} from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { cn } from '#/utils/Styles/cn';
import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';

import { setlistStore, type SetlistState } from '../../stores/setlistStore';
import { addSetlistItem } from '../../useCases/setlist/addSetlistItem';
import { formatSetlistDuration } from '../../useCases/setlist/formatSetlistDuration';
import { goToItem } from '../../useCases/setlist/goToItem';
import { nextItem } from '../../useCases/setlist/nextItem';
import { parseSetlistDuration } from '../../useCases/setlist/parseSetlistDuration';
import { previousItem } from '../../useCases/setlist/previousItem';
import { removeSetlistItem } from '../../useCases/setlist/removeSetlistItem';
import { renameSetlist } from '../../useCases/setlist/renameSetlist';
import { reorderSetlistItems } from '../../useCases/setlist/reorderSetlistItems';
import { setCountIn } from '../../useCases/setlist/setCountIn';
import { toggleAutoAdvance } from '../../useCases/setlist/toggleAutoAdvance';
import { updateSetlistItem } from '../../useCases/setlist/updateSetlistItem';

const DEFAULT_STATE: SetlistState = {
    name: 'Untitled Setlist',
    items: [],
    currentIndex: 0,
    autoAdvance: false,
    countInBars: 1,
};

type SetlistProgressDisplay = {
    currentLabel: string;
    remainingLabel: string;
};

type DurationEditSession = {
    sessionId: number;
    itemId: string;
    initialDraft: string;
    draft: string;
    invalid: boolean;
};

// Derives directly from the `state` already subscribed via useStore rather
// than re-reading setlistStore.value (F11) — a non-reactive path that would
// silently desync if that subscription were ever narrowed.
const buildProgressDisplay = (state: SetlistState): SetlistProgressDisplay => {
    if (state.items.length === 0) {
        return { currentLabel: '0 of 0', remainingLabel: '0:00 remaining' };
    }
    const current = state.currentIndex + 1;
    const total = state.items.length;
    const remaining = state.items
        .slice(state.currentIndex)
        .reduce((sum, item) => sum + item.estimatedDuration + item.gapSeconds, 0);
    return {
        currentLabel: `${current} of ${total}`,
        remainingLabel: `${formatSetlistDuration(remaining)} remaining`,
    };
};

export const SetlistPanel = (): ReactElement => {
    const state = useStore(setlistStore, DEFAULT_STATE);
    const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
    const dragFromIndexRef = useRef<number | null>(null);
    const [editingNameItemId, setEditingNameItemId] = useState<string | null>(null);
    const nextDurationSessionIdRef = useRef(1);
    const activeDurationSessionIdRef = useRef<number | null>(null);
    const [durationEdit, setDurationEdit] = useState<DurationEditSession | null>(null);
    const [editingSetlistName, setEditingSetlistName] = useState(false);
    const [countInText, setCountInText] = useState<string>(String(state.countInBars));

    const hasItems = state.items.length > 0;
    const progress = buildProgressDisplay(state);

    const handleDragStart = (index: number): void => {
        dragFromIndexRef.current = index;
    };

    const handleDragOver = (event: DragEvent<HTMLDivElement>, index: number): void => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setDragOverIndex(index);
    };

    const handleDrop = (index: number): void => {
        const from = dragFromIndexRef.current;
        if (from !== null && from !== index) {
            reorderSetlistItems(from, index);
        }
        dragFromIndexRef.current = null;
        setDragOverIndex(null);
    };

    const handleDragEnd = (): void => {
        dragFromIndexRef.current = null;
        setDragOverIndex(null);
    };

    const handleCommitName = (id: string, next: string): void => {
        const trimmed = next.trim();
        if (trimmed.length > 0) {
            updateSetlistItem(id, { name: trimmed });
        }
        setEditingNameItemId(null);
    };

    const startEditingDuration = (itemId: string, durationSeconds: number): void => {
        const sessionId = nextDurationSessionIdRef.current++;
        activeDurationSessionIdRef.current = sessionId;
        const initialDraft = formatSetlistDuration(durationSeconds);
        setDurationEdit({ sessionId, itemId, initialDraft, draft: initialDraft, invalid: false });
    };

    const closeDurationEditor = (sessionId: number): void => {
        if (activeDurationSessionIdRef.current === sessionId) {
            activeDurationSessionIdRef.current = null;
        }
        setDurationEdit((current) => (current?.sessionId === sessionId ? null : current));
    };

    const commitDuration = (session: DurationEditSession, rawValue: string, keepOpen: boolean): void => {
        if (activeDurationSessionIdRef.current !== session.sessionId) {
            return;
        }
        if (rawValue === session.initialDraft) {
            closeDurationEditor(session.sessionId);
            return;
        }
        const parsed = parseSetlistDuration(rawValue);
        if (parsed === null && keepOpen) {
            setDurationEdit((current) =>
                current?.sessionId === session.sessionId ? { ...current, invalid: true } : current
            );
            return;
        }
        closeDurationEditor(session.sessionId);
        if (parsed !== null) {
            updateSetlistItem(session.itemId, { estimatedDuration: parsed });
        }
    };

    const handleDurationChange = (sessionId: number, value: string): void => {
        setDurationEdit((current) =>
            current?.sessionId === sessionId ? { ...current, draft: value, invalid: false } : current
        );
    };

    const handleDurationBlur = (session: DurationEditSession, rawValue: string): void => {
        commitDuration(session, rawValue, false);
    };

    const handleDurationKeyDown = (event: KeyboardEvent<HTMLInputElement>, session: DurationEditSession): void => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            commitDuration(session, event.currentTarget.value, true);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            closeDurationEditor(session.sessionId);
        }
    };

    const handleCommitSetlistName = (next: string): void => {
        const trimmed = next.trim();
        if (trimmed.length > 0) {
            renameSetlist(trimmed);
        }
        setEditingSetlistName(false);
    };

    const handleAdd = (): void => {
        addSetlistItem(`Song ${state.items.length + 1}`);
    };

    const navigate = (action: () => Promise<void>): void => {
        void action().catch((error: unknown) => {
            notifyUser(error instanceof Error ? error.message : 'Setlist navigation failed', 'error');
        });
    };

    useEffect(() => {
        setCountInText(String(state.countInBars));
    }, [state.countInBars]);

    const handleCountInChange = (raw: string): void => {
        // Hold the transient text locally so an out-of-range keystroke stays
        // visible instead of silently snapping back to the committed value
        // (the input was previously controlled directly on state.countInBars).
        setCountInText(raw);
        const parsed = Number.parseInt(raw, 10);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 8) {
            setCountIn(parsed);
        }
    };

    const handleCountInBlur = (): void => {
        const parsed = Number.parseInt(countInText, 10);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 8) {
            setCountInText(String(state.countInBars));
        }
    };

    return (
        <Stack className="h-full bg-surface-base">
            <Row gap={2} shrink={false} className="border-b border-border-hairline px-3 py-1.5">
                {editingSetlistName ? (
                    <DawCompactInput
                        size="micro"
                        className="w-48"
                        autoFocus
                        defaultValue={state.name}
                        onBlur={(event) => handleCommitSetlistName(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) {
                                event.stopPropagation();
                                return;
                            }
                            if (event.key === 'Enter') {
                                handleCommitSetlistName((event.target as HTMLInputElement).value);
                            } else if (event.key === 'Escape') {
                                setEditingSetlistName(false);
                            }
                        }}
                    />
                ) : (
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="text-xs font-semibold text-foreground hover:text-accent-cyan"
                        onClick={() => setEditingSetlistName(true)}
                    >
                        {state.name}
                    </Button>
                )}

                <div className="text-[10px] text-muted-foreground">
                    <span className="text-foreground/80">{progress.currentLabel}</span>
                    <span className="mx-1">·</span>
                    <span>{progress.remainingLabel}</span>
                </div>

                <Row gap={1} className="ml-auto">
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label="Previous item"
                                disabled={!hasItems}
                                onClick={() => navigate(previousItem)}
                            >
                                <SkipBack className="size-3" aria-hidden="true" />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent>Previous item</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label="Next item"
                                disabled={!hasItems}
                                onClick={() => navigate(nextItem)}
                            >
                                <SkipForward className="size-3" aria-hidden="true" />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent>Next item</TooltipContent>
                    </Tooltip>

                    <div className="mx-1 h-4 w-px bg-border-hairline" aria-hidden="true" />

                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                variant={state.autoAdvance ? 'default' : 'ghost'}
                                size="xs"
                                aria-label={`Auto-advance: ${state.autoAdvance ? 'on' : 'off'}`}
                                aria-pressed={state.autoAdvance}
                                onClick={toggleAutoAdvance}
                            >
                                <Repeat className="size-3" aria-hidden="true" />
                                <span className="ml-1">Auto</span>
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent>Auto-advance to next item</TooltipContent>
                    </Tooltip>

                    <Row gap={1} className="text-[10px] text-muted-foreground">
                        <Timer className="size-3" aria-hidden="true" />
                        <span>Count-in</span>
                        <DawCompactInput
                            size="micro"
                            align="center"
                            className="w-10"
                            type="number"
                            min={0}
                            max={8}
                            value={countInText}
                            onChange={(event) => handleCountInChange(event.target.value)}
                            onBlur={handleCountInBlur}
                            aria-label="Count-in bars"
                        />
                        <span>bars</span>
                    </Row>

                    <div className="mx-1 h-4 w-px bg-border-hairline" aria-hidden="true" />

                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                variant="ghost"
                                size="xs"
                                aria-label="Add setlist item"
                                data-testid="setlist-add-item"
                                onClick={handleAdd}
                            >
                                <Plus className="size-3" aria-hidden="true" />
                                <span className="ml-1">Add</span>
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent>Add item to setlist</TooltipContent>
                    </Tooltip>
                </Row>
            </Row>

            <div className="flex-1 overflow-y-auto">
                {hasItems ? (
                    <div role="grid" aria-label="Setlist items">
                        {state.items.map((item, index) => {
                            const isCurrent = index === state.currentIndex;
                            const isTabStop = index === Math.max(state.currentIndex, 0);
                            const isEditing = editingNameItemId === item.id;
                            return (
                                <div
                                    key={item.id}
                                    role="row"
                                    tabIndex={isTabStop ? 0 : -1}
                                    aria-selected={isCurrent}
                                    draggable
                                    onDragStart={(event) => {
                                        event.dataTransfer.effectAllowed = 'move';
                                        event.dataTransfer.setData('text/plain', item.id);
                                        handleDragStart(index);
                                    }}
                                    onDragOver={(event) => handleDragOver(event, index)}
                                    onDrop={(event) => {
                                        event.preventDefault();
                                        handleDrop(index);
                                    }}
                                    onDragEnd={handleDragEnd}
                                    onClick={() => navigate(() => goToItem(index))}
                                    onKeyDown={(event) =>
                                        handleRovingRowKeyDown(event, 'vertical', () => navigate(() => goToItem(index)))
                                    }
                                    className={cn(
                                        'group flex items-center gap-2 border-b border-border-hairline px-2 py-1.5 cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-border-focus',
                                        isCurrent ? 'bg-surface-overlay' : 'hover:bg-surface-panel',
                                        dragOverIndex === index ? 'border-t-2 border-t-ring' : ''
                                    )}
                                >
                                    <Row
                                        as="span"
                                        justify="center"
                                        shrink={false}
                                        className="size-4 text-muted-foreground opacity-0 group-hover:opacity-100"
                                        aria-hidden="true"
                                    >
                                        <GripVertical className="size-3" />
                                    </Row>

                                    <span
                                        className="h-5 w-1 shrink-0 rounded-full"
                                        style={{ backgroundColor: item.color }}
                                        aria-hidden="true"
                                    />

                                    <span
                                        className={cn(
                                            'w-6 shrink-0 text-center font-mono text-[10px]',
                                            isCurrent ? 'text-accent-cyan font-semibold' : 'text-muted-foreground'
                                        )}
                                    >
                                        {isCurrent ? (
                                            <Play className="mx-auto size-2.5" aria-hidden="true" />
                                        ) : (
                                            index + 1
                                        )}
                                    </span>

                                    <Row grow gap={2}>
                                        {isEditing ? (
                                            <DawCompactInput
                                                size="micro"
                                                autoFocus
                                                defaultValue={item.name}
                                                onClick={(event) => event.stopPropagation()}
                                                onBlur={(event) => handleCommitName(item.id, event.target.value)}
                                                onKeyDown={(event) => {
                                                    event.stopPropagation();
                                                    if (event.nativeEvent.isComposing) {
                                                        return;
                                                    }
                                                    if (event.key === 'Enter') {
                                                        handleCommitName(
                                                            item.id,
                                                            (event.target as HTMLInputElement).value
                                                        );
                                                    } else if (event.key === 'Escape') {
                                                        setEditingNameItemId(null);
                                                    }
                                                }}
                                            />
                                        ) : (
                                            <Button
                                                variant="bare"
                                                size="bare"
                                                type="button"
                                                className="truncate text-xs text-foreground hover:text-accent-cyan text-left"
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    setEditingNameItemId(item.id);
                                                }}
                                            >
                                                {item.name}
                                            </Button>
                                        )}
                                    </Row>

                                    {durationEdit?.itemId === item.id ? (
                                        <DawCompactInput
                                            size="micro"
                                            align="right"
                                            monospace
                                            className="w-14 shrink-0"
                                            autoFocus
                                            aria-label={`Duration for ${item.name}`}
                                            aria-invalid={durationEdit.invalid || undefined}
                                            placeholder="m:ss"
                                            value={durationEdit.draft}
                                            onClick={(event) => event.stopPropagation()}
                                            onDoubleClick={(event) => event.stopPropagation()}
                                            onFocus={(event) => event.currentTarget.select()}
                                            onChange={(event) =>
                                                handleDurationChange(durationEdit.sessionId, event.target.value)
                                            }
                                            onBlur={(event) => handleDurationBlur(durationEdit, event.target.value)}
                                            onKeyDown={(event) => handleDurationKeyDown(event, durationEdit)}
                                        />
                                    ) : (
                                        <Tooltip>
                                            <TooltipTrigger asChild>
                                                <Button
                                                    variant="bare"
                                                    size="bare"
                                                    type="button"
                                                    className="w-14 shrink-0 text-right font-mono text-[10px] text-muted-foreground hover:text-accent-cyan tabular-nums"
                                                    aria-label={`Duration for ${item.name}: ${formatSetlistDuration(item.estimatedDuration)}`}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        startEditingDuration(item.id, item.estimatedDuration);
                                                    }}
                                                    onDoubleClick={(event) => event.stopPropagation()}
                                                >
                                                    {formatSetlistDuration(item.estimatedDuration)}
                                                </Button>
                                            </TooltipTrigger>
                                            <TooltipContent>
                                                Edit song duration (m:ss or seconds; 0:00 disables auto-end)
                                            </TooltipContent>
                                        </Tooltip>
                                    )}

                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <Button
                                                variant="bare"
                                                size="bare"
                                                type="button"
                                                className={cn(
                                                    'size-5 rounded flex items-center justify-center text-[9px] font-bold transition-colors',
                                                    item.autoStop
                                                        ? 'bg-accent-mint/20 text-accent-mint'
                                                        : 'text-muted-foreground hover:text-foreground'
                                                )}
                                                aria-pressed={item.autoStop}
                                                aria-label={`AS: Auto-stop ${item.autoStop ? 'on' : 'off'}`}
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    updateSetlistItem(item.id, { autoStop: !item.autoStop });
                                                }}
                                            >
                                                AS
                                            </Button>
                                        </TooltipTrigger>
                                        <TooltipContent>Auto-stop after this item finishes</TooltipContent>
                                    </Tooltip>

                                    <Row
                                        gap={0.5}
                                        shrink={false}
                                        className="opacity-0 group-hover:opacity-100 focus-within:opacity-100"
                                    >
                                        <Tooltip>
                                            <TooltipTrigger asChild>
                                                <Button
                                                    variant="ghost"
                                                    size="icon-xs"
                                                    aria-label="Move up"
                                                    disabled={index === 0}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        reorderSetlistItems(index, index - 1);
                                                    }}
                                                >
                                                    <ChevronUp className="size-3" aria-hidden="true" />
                                                </Button>
                                            </TooltipTrigger>
                                            <TooltipContent>Move up</TooltipContent>
                                        </Tooltip>
                                        <Tooltip>
                                            <TooltipTrigger asChild>
                                                <Button
                                                    variant="ghost"
                                                    size="icon-xs"
                                                    aria-label="Move down"
                                                    disabled={index === state.items.length - 1}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        reorderSetlistItems(index, index + 1);
                                                    }}
                                                >
                                                    <ChevronDown className="size-3" aria-hidden="true" />
                                                </Button>
                                            </TooltipTrigger>
                                            <TooltipContent>Move down</TooltipContent>
                                        </Tooltip>
                                        <Tooltip>
                                            <TooltipTrigger asChild>
                                                <Button
                                                    variant="ghost"
                                                    size="icon-xs"
                                                    aria-label={`Remove ${item.name}`}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        removeSetlistItem(item.id);
                                                    }}
                                                >
                                                    <Trash2 className="size-3" aria-hidden="true" />
                                                </Button>
                                            </TooltipTrigger>
                                            <TooltipContent>Remove item</TooltipContent>
                                        </Tooltip>
                                    </Row>
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <div className="p-6">
                        <DawEmptyState
                            title="No setlist items"
                            description='Click "Add" to queue a song or cue for live performance.'
                            action={
                                <Button variant="default" size="xs" onClick={handleAdd}>
                                    <Plus className="size-3" aria-hidden="true" />
                                    <span className="ml-1">Add first item</span>
                                </Button>
                            }
                        />
                    </div>
                )}
            </div>
        </Stack>
    );
};
