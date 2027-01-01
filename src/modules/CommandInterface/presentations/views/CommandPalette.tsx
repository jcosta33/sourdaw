import { type KeyboardEvent, type MouseEvent, type ReactElement, type RefObject, useRef, useState } from 'react';

import { Dialog, DialogContent, DialogTitle } from '#/components/ui/dialog';
import { useModalSurface } from '#/components/ui/useModalSurface';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { submitAdmittedPromptRequest, toggleVoiceInput } from '#/modules/AiRuntime/useCases';
import { clipSelectionStore, timelineEditingStore, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { closeCommandPalette } from '#/modules/WorkspaceShell/useCases';
import { cn } from '#/utils/Styles/cn';
import { LIFTED_SURFACE_CLASS_NAME } from '#/utils/UI/liftedSurface';

import { type CommandContext } from '../../models/CommandContext';
import { COMMAND_PALETTE_LABELS } from '../../useCases/commandPaletteLabels';
import { getCommandContext } from '../../useCases/getCommandContext';
import { getCommandInapplicabilityReason } from '../../useCases/getCommandInapplicabilityReason';

import {
    CommandListbox,
    CommandPaletteFooter,
    type CommandPaletteGroup,
    type CommandPaletteItem,
    CommandSearchField,
} from './CommandPaletteRows';
import { discoverCommands, groupSearchResults, searchCommands, updateRecentCommandIds } from './commandRegistry';

const LISTBOX_ID = 'command-palette-listbox';

const handlePaletteOpenChange = (open: boolean): void => {
    if (!open) {
        closeCommandPalette();
    }
};

/** A command that put focus somewhere keeps it there; the closing dialog would send it back to its opener. */
const keepCommandFocus = (event: Event): void => {
    if (document.activeElement !== document.body) {
        event.preventDefault();
    }
};

function resolveActiveIndex(selectedIndex: number, itemCount: number): number {
    if (itemCount === 0) {
        return -1;
    }
    return Math.min(selectedIndex, itemCount - 1);
}

function handleDialogKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Delete' || event.key === 'Backspace') {
        event.stopPropagation();
    }
}

function handleVoiceButtonClick(event: MouseEvent<HTMLButtonElement>): void {
    toggleVoiceInput(event.nativeEvent);
    closeCommandPalette();
}

function executePaletteItem({
    item,
    onCommitted,
}: {
    item: CommandPaletteItem;
    onCommitted: (commandId: string) => void;
}): void {
    if (item.kind === 'ask-agent') {
        closeCommandPalette();
        void submitAdmittedPromptRequest({ prompt: item.query, source: 'prompt-bar' }).catch((error) => {
            logger.error(new Error('Agent request from command search failed', { cause: error }));
        });
        return;
    }
    const entry = item.command;
    if (getCommandInapplicabilityReason(entry) !== null) {
        return;
    }
    const handleCommitted = () => onCommitted(entry.id);
    closeCommandPalette();
    if (typeof entry.action === 'function') {
        entry.action(handleCommitted);
    } else {
        void executeUserAppAction(entry.action, { onCommitted: handleCommitted });
    }
}

function handlePaletteInputKeyDown({
    event,
    activeItem,
    itemCount,
    setSelectedIndex,
    onExecute,
}: {
    event: KeyboardEvent<HTMLInputElement>;
    activeItem: CommandPaletteItem | undefined;
    itemCount: number;
    setSelectedIndex: (updater: (index: number) => number) => void;
    onExecute: (item: CommandPaletteItem) => void;
}): void {
    if (event.nativeEvent.isComposing) {
        return;
    }
    if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSelectedIndex((index) => Math.min(index + 1, itemCount - 1));
    } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSelectedIndex((index) => Math.max(index - 1, 0));
    } else if (event.key === 'Enter' && activeItem) {
        event.preventDefault();
        onExecute(activeItem);
    }
}

function buildPaletteGroups({
    query,
    recentCommandIds,
    context,
}: {
    query: string;
    recentCommandIds: readonly string[];
    context: CommandContext;
}): { groups: CommandPaletteGroup[]; commandCount: number } {
    const trimmedQuery = query.trim();
    const results = searchCommands(query);
    let sourceGroups: ReturnType<typeof groupSearchResults>;
    if (trimmedQuery) {
        sourceGroups = groupSearchResults(results);
    } else {
        sourceGroups = discoverCommands(results, recentCommandIds, context);
    }

    const groups: CommandPaletteGroup[] = sourceGroups.map((group) => ({
        id: group.id,
        label: group.label,
        items: group.entries.map((command) => ({
            kind: 'command',
            id: `command-palette-option-${command.id}`,
            command,
            inapplicabilityReason: getCommandInapplicabilityReason(command, context),
        })),
    }));

    if (trimmedQuery) {
        groups.push({
            id: 'ask-agent',
            label: results.length > 0 ? 'Or' : 'No match',
            items: [{ kind: 'ask-agent', id: 'command-palette-ask-agent', query: trimmedQuery }],
        });
    }

    return { groups, commandCount: results.length };
}

type CommandPaletteDialogProps = {
    open: boolean;
    inputRef: RefObject<HTMLInputElement | null>;
    query: string;
    groups: CommandPaletteGroup[];
    commandCount: number;
    activeIndex: number;
    activeOptionId: string | undefined;
    onQueryChange: (query: string) => void;
    onInputKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
    onSelect: (item: CommandPaletteItem) => void;
    onHover: (index: number) => void;
};

function CommandPaletteDialog({
    open,
    inputRef,
    query,
    groups,
    commandCount,
    activeIndex,
    activeOptionId,
    onQueryChange,
    onInputKeyDown,
    onSelect,
    onHover,
}: CommandPaletteDialogProps): ReactElement {
    return (
        <Dialog open={open} onOpenChange={handlePaletteOpenChange}>
            <DialogContent
                frame="none"
                showCloseButton={false}
                aria-modal="true"
                aria-describedby={undefined}
                onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    inputRef.current?.focus();
                }}
                onCloseAutoFocus={keepCommandFocus}
                onKeyDown={handleDialogKeyDown}
                className={cn(
                    'top-[6px] left-1/2 flex w-[700px] max-w-[calc(100vw-48px)] -translate-x-1/2 translate-y-0 flex-col gap-0 overflow-hidden p-0 tabular-nums select-none sm:max-w-[calc(100vw-48px)]',
                    LIFTED_SURFACE_CLASS_NAME
                )}
            >
                <DialogTitle className="sr-only">{COMMAND_PALETTE_LABELS.title}</DialogTitle>
                <CommandSearchField
                    inputRef={inputRef}
                    open={open}
                    listboxId={LISTBOX_ID}
                    activeOptionId={activeOptionId}
                    query={query}
                    onQueryChange={onQueryChange}
                    onKeyDown={onInputKeyDown}
                    onVoiceClick={handleVoiceButtonClick}
                />
                <CommandListbox
                    id={LISTBOX_ID}
                    groups={groups}
                    activeIndex={activeIndex}
                    onSelect={onSelect}
                    onHover={onHover}
                />
                <CommandPaletteFooter hasQuery={query.trim().length > 0} commandCount={commandCount} />
            </DialogContent>
        </Dialog>
    );
}

export const CommandPalette = (): ReactElement => {
    const commandPaletteOpen = useStore(workspaceStore)?.commandPaletteOpen ?? false;
    useModalSurface(commandPaletteOpen);
    // Context gates read these public stores; their changes must refresh both
    // discovery ordering and the availability shown on already visible options.
    const tracks = useStore(trackStore);
    const selection = useStore(clipSelectionStore);
    const automation = useStore(automationStore);
    const timelineEditing = useStore(timelineEditingStore);
    const [query, setQuery] = useState('');
    const [selectedIndex, setSelectedIndex] = useState(0);
    // Session-only component state: recents never enter project or undo history.
    const [recentCommandIds, setRecentCommandIds] = useState<string[]>([]);
    const inputRef = useRef<HTMLInputElement>(null);

    const [prevOpen, setPrevOpen] = useState(commandPaletteOpen);
    if (prevOpen !== commandPaletteOpen) {
        setPrevOpen(commandPaletteOpen);
        if (commandPaletteOpen) {
            setQuery('');
            setSelectedIndex(0);
        }
    }

    const context = getCommandContext({ tracks, selection, automation, timelineEditing });
    const { groups, commandCount } = buildPaletteGroups({ query, recentCommandIds, context });
    const flattenedItems = groups.flatMap((group) => group.items);
    // Every keyboard and active-descendant lookup uses the same visual order
    // as the grouped list, including when recents reorder empty-query results.
    const activeIndex = resolveActiveIndex(selectedIndex, flattenedItems.length);
    const activeItem = flattenedItems[activeIndex];

    const handleSelect = (item: CommandPaletteItem): void =>
        executePaletteItem({
            item,
            onCommitted: (commandId) => {
                setRecentCommandIds((recentIds) => updateRecentCommandIds(recentIds, commandId));
            },
        });

    return (
        <CommandPaletteDialog
            open={commandPaletteOpen}
            inputRef={inputRef}
            query={query}
            groups={groups}
            commandCount={commandCount}
            activeIndex={activeIndex}
            activeOptionId={activeItem?.id}
            onQueryChange={(nextQuery) => {
                setQuery(nextQuery);
                setSelectedIndex(0);
            }}
            onInputKeyDown={(event) =>
                handlePaletteInputKeyDown({
                    event,
                    activeItem,
                    itemCount: flattenedItems.length,
                    setSelectedIndex,
                    onExecute: handleSelect,
                })
            }
            onSelect={handleSelect}
            onHover={setSelectedIndex}
        />
    );
};
