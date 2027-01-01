import { Fragment, type ReactElement, useEffect, useState } from 'react';

import { Button } from '#/components/ui/button';
import { currentKeyboardLayoutMap, loadKeyboardLayoutMap } from '#/infra/keyboardLayout/keyboardLayoutMap';
import { useStore } from '#/infra/store/useStore';
import { shortcutStore, type ShortcutDefinition, type ShortcutStoreState } from '#/modules/CommandInterface/stores';
import {
    findShortcutConflicts,
    formatShortcutCombo,
    resetShortcutMappings,
    setShortcutMapping,
    shortcutComboFromKeyPress,
} from '#/modules/CommandInterface/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { LoopStationShortcutsGrid } from './preferences/LoopStationShortcutsGrid';
import {
    CATEGORY_LABELS,
    LEFT_COLUMN_CATEGORIES,
    partitionShortcuts,
    RIGHT_COLUMN_CATEGORIES,
} from './preferences/shortcutsLayout';
import { PreferencesPage } from './PreferencesPage';

// §10.2 item 1 — This section used to read from a second, parallel
// `Workspace/models/Shortcuts.ts` store, which duplicated every binding
// the Command shortcut engine already owned. Both stores fired on the
// same keydown, leading to double-dispatched actions. The stores are
// now unified under `CommandInterface/stores/shortcutStore` — this component is
// the editor for that single source of truth.

const CAPTURE_IGNORED_KEYS = ['Meta', 'Shift', 'Alt', 'Control', 'CapsLock'];

const FALLBACK_STATE: ShortcutStoreState = {
    definitions: [],
    customMappings: {},
};

/** A bare Escape ends the capture; Escape with modifiers (Shift+Escape is MIDI panic) is still bindable. */
function isCaptureCancel(event: KeyboardEvent): boolean {
    return event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * Binds `combo` to the definition, asking first when other commands already
 * hold it (Logic Pro and REAPER key-command convention): confirming moves the
 * key to this command, cancelling changes nothing.
 */
async function assignShortcut(definitionId: string, combo: string): Promise<void> {
    const state = shortcutStore.value;
    const target = state?.definitions.find((definition) => definition.id === definitionId);
    if (!state || !target) {
        return;
    }
    const holders = findShortcutConflicts(state, definitionId, combo);
    if (holders.length > 0) {
        const holderLabels = holders.map((holder) => holder.label).join(', ');
        const reassign = await confirmUser({
            title: 'Shortcut already in use',
            message: `${formatShortcutCombo(combo)} is assigned to ${holderLabels}. Reassign it to ${target.label}?`,
            confirmLabel: 'Reassign',
        });
        if (!reassign) {
            return;
        }
    }
    setShortcutMapping(definitionId, combo);
}

function formatPendingDisplay(pendingCombo: string | null): string | null {
    if (pendingCombo === null) {
        return null;
    }
    return formatShortcutCombo(pendingCombo);
}

function resetMappings(): void {
    resetShortcutMappings();
}

const ShortcutKeysDisplay = ({ keys }: { keys: readonly string[] }): ReactElement => {
    if (keys.length === 0) {
        return <span className="shrink-0 text-choice-idle">Unassigned</span>;
    }
    return (
        <span className="shrink-0 text-text-primary [word-spacing:1px]">
            {keys.map((combo, index) => (
                <Fragment key={combo}>
                    {index > 0 ? (
                        <span aria-hidden="true" className="mx-1.5 text-choice-idle">
                            /
                        </span>
                    ) : null}
                    {formatShortcutCombo(combo)}
                </Fragment>
            ))}
        </span>
    );
};

type ShortcutRowProps = {
    definition: ShortcutDefinition;
    keys: readonly string[];
    isEditing: boolean;
    pendingDisplay: string | null;
    onStartEdit: (definitionId: string) => void;
    onCancelEdit: () => void;
};

const ShortcutRow = ({
    definition,
    keys,
    isEditing,
    pendingDisplay,
    onStartEdit,
    onCancelEdit,
}: ShortcutRowProps): ReactElement => {
    if (isEditing) {
        return (
            <div className="flex h-6 w-full items-center justify-between gap-2 rounded-sm text-xs leading-4 text-text-primary">
                <span className="min-w-0 truncate">{definition.label}</span>
                <span className="inline-flex shrink-0 items-center gap-2.5">
                    <button
                        type="button"
                        className="inline-flex h-6 cursor-pointer items-center rounded-sm text-xs text-text-secondary hover:text-text-primary focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        onClick={onCancelEdit}
                    >
                        Cancel
                    </button>
                    <span
                        role="status"
                        className="daw-recess inline-flex h-6 items-center rounded-sm px-[9px] text-xs leading-4 whitespace-nowrap text-lit"
                    >
                        {pendingDisplay ?? 'Press keys…'}
                    </span>
                </span>
            </div>
        );
    }

    return (
        <button
            type="button"
            className="flex h-6 w-full cursor-pointer items-center justify-between gap-2 rounded-sm text-left text-xs leading-4 text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={() => onStartEdit(definition.id)}
        >
            <span className="min-w-0 truncate">{definition.label}</span>
            <ShortcutKeysDisplay keys={keys} />
        </button>
    );
};

type ShortcutColumnProps = {
    categories: readonly ShortcutDefinition['category'][];
    grouped: Map<ShortcutDefinition['category'], ShortcutDefinition[]>;
    customMappings: Record<string, string[]>;
    editingId: string | null;
    pendingDisplay: string | null;
    onStartEdit: (definitionId: string) => void;
    onCancelEdit: () => void;
};

const ShortcutColumn = ({
    categories,
    grouped,
    customMappings,
    editingId,
    pendingDisplay,
    onStartEdit,
    onCancelEdit,
}: ShortcutColumnProps): ReactElement | null => {
    const visibleCategories = categories.filter((category) => (grouped.get(category)?.length ?? 0) > 0);
    if (visibleCategories.length === 0) {
        return null;
    }

    return (
        <div className="min-w-0 [&>section+section]:mt-[30px]">
            {visibleCategories.map((category) => {
                const items = grouped.get(category) ?? [];
                return (
                    <section key={category}>
                        <h3 className="h-[22px] text-[13px] leading-[18px] text-text-primary">
                            {CATEGORY_LABELS[category]}
                        </h3>
                        {items.map((def) => (
                            <ShortcutRow
                                key={def.id}
                                definition={def}
                                keys={customMappings[def.id] ?? def.defaultKeys}
                                isEditing={editingId === def.id}
                                pendingDisplay={pendingDisplay}
                                onStartEdit={onStartEdit}
                                onCancelEdit={onCancelEdit}
                            />
                        ))}
                    </section>
                );
            })}
        </div>
    );
};

type ShortcutKeyCaptureOptions = {
    editingId: string | null;
    assigning: boolean;
    onCancel: () => void;
    onCapture: (definitionId: string, combo: string) => void;
};

function useShortcutKeyCapture({ editingId, assigning, onCancel, onCapture }: ShortcutKeyCaptureOptions): void {
    useEffect(() => {
        if (!editingId || assigning) {
            return undefined;
        }
        // Capture phase on window, ahead of the global shortcut listener and the
        // dialogs' own Escape handling, so the press binds and nothing else runs.
        const handleKey = (event: KeyboardEvent) => {
            event.preventDefault();
            event.stopPropagation();
            if (CAPTURE_IGNORED_KEYS.includes(event.key)) {
                return;
            }
            if (isCaptureCancel(event)) {
                onCancel();
                return;
            }
            onCapture(editingId, shortcutComboFromKeyPress(event, currentKeyboardLayoutMap()));
        };
        void loadKeyboardLayoutMap();
        window.addEventListener('keydown', handleKey, true);
        return () => window.removeEventListener('keydown', handleKey, true);
    }, [editingId, assigning, onCancel, onCapture]);
}

export const ShortcutsSection = (): ReactElement => {
    const state = useStore<ShortcutStoreState>(shortcutStore, FALLBACK_STATE);
    const [editingId, setEditingId] = useState<string | null>(null);
    // A captured combo that another command holds waits on the reassignment
    // prompt. The inline status field keeps showing that combo until answered,
    // and the capture listener pauses so the prompt's own keys reach it.
    const [pendingCombo, setPendingCombo] = useState<string | null>(null);
    const assigning = pendingCombo !== null;
    const cancelEdit = (): void => setEditingId(null);

    const captureShortcut = (definitionId: string, combo: string): void => {
        setPendingCombo(combo);
        void assignShortcut(definitionId, combo).finally(() => {
            setPendingCombo(null);
            setEditingId(null);
        });
    };

    useShortcutKeyCapture({ editingId, assigning, onCancel: cancelEdit, onCapture: captureShortcut });

    const { grouped, loopStationPads, loopStationRowCount } = partitionShortcuts(state.definitions);
    const pendingDisplay = formatPendingDisplay(pendingCombo);

    return (
        <PreferencesPage
            title="Keyboard Shortcuts"
            actions={
                <Button size="sm" lamp={false} className="px-2.5 text-xs" onClick={resetMappings}>
                    Reset to Defaults
                </Button>
            }
        >
            <div>
                <div className="grid grid-cols-2 gap-x-10 @max-[780px]:grid-cols-1 @max-[780px]:gap-y-[30px]">
                    <ShortcutColumn
                        categories={LEFT_COLUMN_CATEGORIES}
                        grouped={grouped}
                        customMappings={state.customMappings}
                        editingId={editingId}
                        pendingDisplay={pendingDisplay}
                        onStartEdit={setEditingId}
                        onCancelEdit={cancelEdit}
                    />
                    <ShortcutColumn
                        categories={RIGHT_COLUMN_CATEGORIES}
                        grouped={grouped}
                        customMappings={state.customMappings}
                        editingId={editingId}
                        pendingDisplay={pendingDisplay}
                        onStartEdit={setEditingId}
                        onCancelEdit={cancelEdit}
                    />
                </div>

                {loopStationPads.length > 0 ? (
                    <LoopStationShortcutsGrid
                        pads={loopStationPads}
                        rowCount={loopStationRowCount}
                        customMappings={state.customMappings}
                        editingId={editingId}
                        pendingDisplay={pendingDisplay}
                        formatCombo={formatShortcutCombo}
                        onStartEdit={setEditingId}
                        onCancelEdit={cancelEdit}
                    />
                ) : null}
            </div>
        </PreferencesPage>
    );
};
