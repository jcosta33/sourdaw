import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { LOOP_STATION_COLUMN_COUNT, type LoopStationPadEntry, type LoopStationPadKind } from './shortcutsLayout';

type LoopStationShortcutsGridProps = {
    pads: readonly LoopStationPadEntry[];
    rowCount: number;
    customMappings: Record<string, string[]>;
    editingId: string | null;
    pendingDisplay: string | null;
    formatCombo: (combo: string) => string;
    onStartEdit: (definitionId: string) => void;
    onCancelEdit: () => void;
};

const PAD_COLUMNS = Array.from({ length: LOOP_STATION_COLUMN_COUNT }, (_, column) => column);

const BASE_PAD_BUTTON_CLASS_NAME =
    'inline-flex h-7 cursor-pointer items-center rounded-sm px-[7px] text-left text-xs leading-4 whitespace-nowrap transition-colors focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring';

function padLookupKey(row: number, col: number, kind: LoopStationPadKind): string {
    return `${row}:${col}:${kind}`;
}

function formatPadBinding(keys: readonly string[], formatCombo: (combo: string) => string): string {
    if (keys.length === 0) {
        return 'Unassigned';
    }
    return keys.map(formatCombo).join(' / ');
}

type PadStateClassNameOptions = {
    kind: LoopStationPadKind;
    isEditing: boolean;
    isUnassigned: boolean;
};

function padStateClassName(options: PadStateClassNameOptions): string {
    if (options.isEditing) {
        return 'daw-recess text-lit';
    }
    if (options.isUnassigned) {
        return 'text-choice-idle hover:bg-choice-fill-hover';
    }
    if (options.kind === 'play') {
        return 'text-text-primary hover:bg-choice-fill-hover';
    }
    return 'text-text-secondary hover:bg-choice-fill-hover hover:text-text-primary';
}

type PadButtonLabelOptions = {
    isEditing: boolean;
    pendingDisplay: string | null;
    isUnassigned: boolean;
    displayLabel: string;
};

function padButtonLabel(options: PadButtonLabelOptions): string {
    if (options.isEditing) {
        return options.pendingDisplay ?? '…';
    }
    if (options.isUnassigned) {
        return '—';
    }
    return options.displayLabel;
}

function findEditingPad(pads: readonly LoopStationPadEntry[], editingId: string | null): LoopStationPadEntry | null {
    if (editingId === null) {
        return null;
    }
    return pads.find((pad) => pad.definition.id === editingId) ?? null;
}

type PadButtonProps = {
    entry: LoopStationPadEntry;
    customMappings: Record<string, string[]>;
    editingId: string | null;
    pendingDisplay: string | null;
    formatCombo: (combo: string) => string;
    onStartEdit: (definitionId: string) => void;
};

const PadButton = ({
    entry,
    customMappings,
    editingId,
    pendingDisplay,
    formatCombo,
    onStartEdit,
}: PadButtonProps): ReactElement => {
    const { definition, kind } = entry;
    const keys = customMappings[definition.id] ?? definition.defaultKeys;
    const isUnassigned = keys.length === 0;
    const displayLabel = formatPadBinding(keys, formatCombo);
    const isEditing = editingId === definition.id;

    return (
        <button
            type="button"
            aria-label={`${definition.label}, ${displayLabel}`}
            className={cn(
                BASE_PAD_BUTTON_CLASS_NAME,
                kind === 'play' && 'min-w-[27px]',
                padStateClassName({ kind, isEditing, isUnassigned })
            )}
            onClick={() => onStartEdit(definition.id)}
        >
            {padButtonLabel({ isEditing, pendingDisplay, isUnassigned, displayLabel })}
        </button>
    );
};

type LoopStationGridFooterProps = {
    editingPad: LoopStationPadEntry | null;
    pendingDisplay: string | null;
    onCancelEdit: () => void;
};

const LoopStationGridFooter = ({
    editingPad,
    pendingDisplay,
    onCancelEdit,
}: LoopStationGridFooterProps): ReactElement => {
    if (!editingPad) {
        return <p className="mt-2 text-[11px] leading-[15px] text-text-tertiary">Left key plays, right key records.</p>;
    }

    return (
        <div className="mt-2 flex h-6 items-center justify-between gap-2 text-xs leading-4 text-text-primary">
            <span className="min-w-0 truncate">{editingPad.definition.label}</span>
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
};

export const LoopStationShortcutsGrid = ({
    pads,
    rowCount,
    customMappings,
    editingId,
    pendingDisplay,
    formatCombo,
    onStartEdit,
    onCancelEdit,
}: LoopStationShortcutsGridProps): ReactElement => {
    const padByKey = new Map<string, LoopStationPadEntry>();
    for (const pad of pads) {
        padByKey.set(padLookupKey(pad.row, pad.col, pad.kind), pad);
    }

    const rowNumbers = Array.from({ length: rowCount }, (_, row) => row);
    const editingPad = findEditingPad(pads, editingId);

    return (
        <section>
            <h3 className="mt-[30px] h-[22px] text-[13px] leading-[18px] text-text-primary">Loop Station</h3>
            <div className="mt-0.5 overflow-x-auto">
                <div className="grid min-w-[520px] grid-cols-[48px_repeat(8,minmax(0,1fr))]">
                    <span className="text-[11px] leading-5 text-text-tertiary" />
                    {PAD_COLUMNS.map((col) => (
                        <span key={col} className="pl-[7px] text-[11px] leading-5 text-text-tertiary">
                            Col {col + 1}
                        </span>
                    ))}

                    {rowNumbers.map((row) => (
                        <div key={`row-${row}`} className="contents">
                            <span className="text-[11px] leading-7 text-text-tertiary">Row {row + 1}</span>
                            {PAD_COLUMNS.map((col) => {
                                const playPad = padByKey.get(padLookupKey(row, col, 'play'));
                                const recordPad = padByKey.get(padLookupKey(row, col, 'record'));
                                return (
                                    <div key={`cell-${row}-${col}`} className="flex items-center gap-0.5">
                                        {playPad ? (
                                            <PadButton
                                                entry={playPad}
                                                customMappings={customMappings}
                                                editingId={editingId}
                                                pendingDisplay={pendingDisplay}
                                                formatCombo={formatCombo}
                                                onStartEdit={onStartEdit}
                                            />
                                        ) : null}
                                        {recordPad ? (
                                            <PadButton
                                                entry={recordPad}
                                                customMappings={customMappings}
                                                editingId={editingId}
                                                pendingDisplay={pendingDisplay}
                                                formatCombo={formatCombo}
                                                onStartEdit={onStartEdit}
                                            />
                                        ) : null}
                                    </div>
                                );
                            })}
                        </div>
                    ))}
                </div>
            </div>

            <LoopStationGridFooter
                editingPad={editingPad}
                pendingDisplay={pendingDisplay}
                onCancelEdit={onCancelEdit}
            />
        </section>
    );
};
