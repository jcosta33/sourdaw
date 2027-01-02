import { type KeyboardEvent, type MouseEvent, type ReactElement, type RefObject } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type CommandEntry } from './commandRegistry';

export type CommandPaletteItem =
    | {
          kind: 'command';
          id: string;
          command: CommandEntry;
          inapplicabilityReason: string | null;
      }
    | {
          kind: 'ask-agent';
          id: 'command-palette-ask-agent';
          query: string;
      };

export type CommandPaletteGroup = {
    id: string;
    label: string;
    items: CommandPaletteItem[];
};

function SearchIcon(): ReactElement {
    return (
        <svg
            viewBox="0 0 16 16"
            className="block size-3.5 shrink-0 fill-none stroke-current"
            strokeWidth={1.37}
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M2.6 7A4.4 4.4 0 1 0 11.4 7A4.4 4.4 0 1 0 2.6 7M10.2 10.2 13.6 13.6" />
        </svg>
    );
}

function MicIcon(): ReactElement {
    return (
        <svg
            viewBox="0 0 16 16"
            className="block size-3.5 shrink-0 fill-none stroke-current"
            strokeWidth={1.37}
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M8 2A2.1 2.1 0 0 0 5.9 4.1V7.6A2.1 2.1 0 0 0 10.1 7.6V4.1A2.1 2.1 0 0 0 8 2ZM3.6 7.4A4.4 4.4 0 0 0 12.4 7.4M8 11.8V14.2" />
        </svg>
    );
}

function ReturnIcon(): ReactElement {
    return (
        <svg
            viewBox="0 0 16 16"
            className="block size-4 shrink-0 fill-none stroke-current text-text-primary"
            strokeWidth={1.2}
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M13 3.2V9H3.2M6.4 5.8 3.2 9 6.4 12.2" />
        </svg>
    );
}

function getOptionToneClass({ isDisabled, isSelected }: { isDisabled: boolean; isSelected: boolean }): string {
    if (isDisabled) {
        return 'text-choice-idle';
    }
    return isSelected ? 'text-text-primary' : 'text-text-secondary';
}

function formatFooterSummary({ hasQuery, commandCount }: { hasQuery: boolean; commandCount: number }): string {
    if (!hasQuery) {
        return 'Suggestions';
    }
    if (commandCount === 0) {
        return '';
    }
    return commandCount === 1 ? '1 command' : `${commandCount} commands`;
}

type ResolvedOptionDisplay = {
    label: string;
    description: string;
    shortcut: string;
    inapplicabilityReason: string | null;
    labelId: string;
    descriptionId: string | undefined;
    shortcutId: string | undefined;
    ariaDescribedBy: string | undefined;
};

function resolveBaseOptionDisplay(
    item: CommandPaletteItem
): Omit<ResolvedOptionDisplay, 'labelId' | 'descriptionId' | 'shortcutId' | 'ariaDescribedBy'> {
    if (item.kind === 'command') {
        return {
            label: item.command.label,
            description: item.command.description,
            shortcut: item.command.shortcut ?? '',
            inapplicabilityReason: item.inapplicabilityReason,
        };
    }
    return {
        label: 'Ask the agent',
        description: `Sends “${item.query}” as a request`,
        shortcut: '',
        inapplicabilityReason: null,
    };
}

function resolveOptionDisplay(item: CommandPaletteItem): ResolvedOptionDisplay {
    const base = resolveBaseOptionDisplay(item);

    const labelId = `${item.id}-label`;
    const descriptionText = base.inapplicabilityReason ?? base.description;
    const descriptionId = descriptionText.length > 0 ? `${item.id}-description` : undefined;
    const shortcutId = base.shortcut.length > 0 ? `${item.id}-shortcut` : undefined;
    const describedByIds = [descriptionId, shortcutId].filter((id): id is string => id !== undefined);
    const ariaDescribedBy = describedByIds.length > 0 ? describedByIds.join(' ') : undefined;

    return {
        ...base,
        labelId,
        descriptionId,
        shortcutId,
        ariaDescribedBy,
    };
}

type CommandSearchFieldProps = {
    inputRef: RefObject<HTMLInputElement | null>;
    open: boolean;
    listboxId: string;
    activeOptionId: string | undefined;
    query: string;
    onQueryChange: (value: string) => void;
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
    onVoiceClick: (event: MouseEvent<HTMLButtonElement>) => void;
};

export function CommandSearchField({
    inputRef,
    open,
    listboxId,
    activeOptionId,
    query,
    onQueryChange,
    onKeyDown,
    onVoiceClick,
}: CommandSearchFieldProps): ReactElement {
    return (
        <div className="daw-recess mx-1.5 mt-[5px] flex h-7 shrink-0 items-center gap-2.5 rounded-sm pr-1.5 pl-2.5 text-sm leading-5 text-text-primary">
            <SearchIcon />
            <input
                ref={inputRef}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={open}
                aria-haspopup="listbox"
                aria-controls={listboxId}
                aria-activedescendant={activeOptionId}
                value={query}
                onChange={(event) => onQueryChange(event.target.value)}
                onKeyDown={onKeyDown}
                placeholder="Type a command..."
                data-testid="command-palette-input"
                className="h-full min-w-0 flex-1 border-0 bg-transparent text-sm leading-5 text-text-primary shadow-none outline-none placeholder:text-text-tertiary focus-visible:outline-none"
            />
            <button
                type="button"
                aria-label="Voice command (hold V)"
                title="Voice command (hold V)"
                data-voice-command-control="true"
                onClick={onVoiceClick}
                className="grid h-[22px] w-[26px] shrink-0 place-items-center rounded-sm text-text-tertiary hover:text-text-primary focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-border-focus"
            >
                <MicIcon />
            </button>
        </div>
    );
}

type CommandOptionRowProps = {
    item: CommandPaletteItem;
    groupLabel: string;
    headingId: string;
    isFirstInGroup: boolean;
    index: number;
    activeIndex: number;
    onSelect: (item: CommandPaletteItem) => void;
    onHover: (index: number) => void;
};

function CommandOptionColumns({
    display,
    toneClass,
    showReturnIcon,
}: {
    display: ResolvedOptionDisplay;
    toneClass: string;
    showReturnIcon: boolean;
}): ReactElement {
    return (
        <>
            <span id={display.labelId} className="min-w-0 truncate">
                {display.label}
            </span>
            {display.inapplicabilityReason === null ? (
                <span
                    id={display.descriptionId}
                    className="min-w-0 truncate text-xs leading-4 text-text-tertiary max-[639px]:hidden"
                >
                    {display.description}
                </span>
            ) : (
                <span
                    id={display.descriptionId}
                    className="min-w-0 text-xs leading-4 text-text-tertiary max-[639px]:col-start-1 max-[639px]:row-start-2"
                >
                    {display.inapplicabilityReason}
                </span>
            )}
            <span
                id={display.shortcutId}
                className={cn(
                    'shrink-0 tracking-[0.04em] whitespace-nowrap max-[639px]:col-start-2 max-[639px]:row-start-1',
                    toneClass
                )}
            >
                {display.shortcut}
            </span>
            {showReturnIcon ? (
                <span className="max-[639px]:col-start-3 max-[639px]:row-start-1">
                    <ReturnIcon />
                </span>
            ) : (
                <span aria-hidden="true" />
            )}
        </>
    );
}

function CommandOptionRow({
    item,
    groupLabel,
    headingId,
    isFirstInGroup,
    index,
    activeIndex,
    onSelect,
    onHover,
}: CommandOptionRowProps): ReactElement {
    const isSelected = index === activeIndex;
    const display = resolveOptionDisplay(item);
    const isDisabled = display.inapplicabilityReason !== null;
    const toneClass = getOptionToneClass({ isDisabled, isSelected });

    return (
        <div
            className={cn(
                'grid min-h-7 grid-cols-[96px_1fr] items-center rounded-sm',
                isSelected ? 'bg-[var(--color-choice-fill)]' : 'hover:bg-[var(--color-choice-fill-hover)]'
            )}
        >
            {isFirstInGroup ? (
                <span id={headingId} className="truncate pl-2.5 text-xs leading-4 text-text-tertiary">
                    {groupLabel}
                </span>
            ) : (
                <span aria-hidden="true" />
            )}
            <button
                type="button"
                id={item.id}
                role="option"
                aria-selected={isSelected}
                aria-disabled={isDisabled}
                aria-labelledby={display.labelId}
                aria-describedby={display.ariaDescribedBy}
                onClick={() => onSelect(item)}
                // Real pointer motion may select an option; filtering-induced
                // mouseenter events must not clobber the keyboard's active index.
                onPointerMove={() => onHover(index)}
                className={cn(
                    'grid min-h-7 w-full grid-cols-[200px_1fr_auto_18px] items-center gap-x-3 rounded-sm pr-2 pl-2.5 text-left text-xs leading-4 whitespace-normal outline-none max-[639px]:grid-cols-[1fr_auto_18px]',
                    toneClass
                )}
            >
                <CommandOptionColumns
                    display={display}
                    toneClass={toneClass}
                    showReturnIcon={isSelected && !isDisabled}
                />
            </button>
        </div>
    );
}

type CommandListboxProps = {
    id: string;
    groups: CommandPaletteGroup[];
    activeIndex: number;
    onSelect: (item: CommandPaletteItem) => void;
    onHover: (index: number) => void;
};

export function CommandListbox({ id, groups, activeIndex, onSelect, onHover }: CommandListboxProps): ReactElement {
    let nextIndex = 0;
    const indexedGroups = groups.map((group) => ({
        ...group,
        items: group.items.map((item) => ({ item, index: nextIndex++ })),
    }));

    return (
        <div id={id} role="listbox" aria-label="Commands" className="max-h-[420px] overflow-y-auto px-1.5 py-2">
            {indexedGroups.map((group, groupIndex) => {
                const headingId = `${id}-group-${groupIndex}`;
                return (
                    <section
                        key={group.id}
                        role="group"
                        aria-labelledby={headingId}
                        className={groupIndex > 0 ? 'mt-2' : undefined}
                    >
                        {group.items.map(({ item, index }, itemIndex) => (
                            <CommandOptionRow
                                key={item.id}
                                item={item}
                                groupLabel={group.label}
                                headingId={headingId}
                                isFirstInGroup={itemIndex === 0}
                                index={index}
                                activeIndex={activeIndex}
                                onSelect={onSelect}
                                onHover={onHover}
                            />
                        ))}
                    </section>
                );
            })}
        </div>
    );
}

export function CommandPaletteFooter({
    hasQuery,
    commandCount,
}: {
    hasQuery: boolean;
    commandCount: number;
}): ReactElement {
    return (
        <footer className="flex h-[34px] shrink-0 items-center gap-[18px] border-t border-border-soft pr-3.5 pl-4 text-caption leading-[15px] text-text-tertiary">
            <span className="flex-1">{formatFooterSummary({ hasQuery, commandCount })}</span>
            <span>↑ ↓ choose</span>
            <span>Return runs it</span>
            <span>Esc closes</span>
        </footer>
    );
}
