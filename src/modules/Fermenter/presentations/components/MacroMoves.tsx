/**
 * The chosen macro's moves: a heading with the remove and add keys, then a display with one row for each
 * target and the fields of the chosen row.
 */
import { useRef, type ReactElement, type Ref } from 'react';

import { Trash2 } from 'lucide-react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type FermenterMacroTarget } from '../../models/FermenterPatch';

import { claimRepeatedEnter } from './claimRepeatedEnter';
import { MacroMoveRow } from './MacroMoveRow';
import { MacroTargetFields } from './MacroTargetFields';
import { createMacroTarget, MAX_TARGETS_PER_MACRO, TARGET_PARAMS, targetLabel, targetRows } from './macroTargets';

type MacroMovesProps = {
    macroName: string;
    targets: readonly FermenterMacroTarget[];
    chosenRow: number;
    onChooseRow: (row: number) => void;
    onChange: (targets: FermenterMacroTarget[], chosenRow: number) => void;
};

type MovesHeadingProps = {
    macroName: string;
    /** The target the remove key acts on. */
    chosen: FermenterMacroTarget | undefined;
    isFull: boolean;
    addRef: Ref<HTMLButtonElement>;
    onRemove: () => void;
    onAdd: () => void;
};

const MovesHeading = ({ macroName, chosen, isFull, addRef, onRemove, onAdd }: MovesHeadingProps): ReactElement => (
    <div className="mt-1 flex items-center gap-2">
        <h4 className="min-w-0 flex-1 truncate text-xs font-medium leading-4 text-text-primary">{macroName} moves</h4>
        {/* A key that is off stays focusable, so that its reason can be read. */}
        <DeviceControlReason reason={chosen ? null : 'This macro has no target to remove.'}>
            {(reasonId) => (
                <div className="flex">
                    <Button
                        type="button"
                        size="icon-panel-sm"
                        aria-label={chosen ? `Remove ${targetLabel(String(chosen.target))}` : 'Remove target'}
                        aria-disabled={chosen ? undefined : true}
                        aria-describedby={reasonId}
                        onKeyDown={claimRepeatedEnter}
                        onClick={onRemove}
                    >
                        <Trash2 aria-hidden="true" className={chosen ? undefined : 'opacity-50'} />
                    </Button>
                </div>
            )}
        </DeviceControlReason>
        <DeviceControlReason reason={isFull ? 'You can add up to three targets.' : null}>
            {(reasonId) => (
                <div className="flex">
                    <Button
                        ref={addRef}
                        type="button"
                        size="panel-sm"
                        aria-disabled={isFull || undefined}
                        aria-describedby={reasonId}
                        onKeyDown={claimRepeatedEnter}
                        onClick={onAdd}
                    >
                        <span className={isFull ? 'opacity-50' : undefined}>Add target</span>
                    </Button>
                </div>
            )}
        </DeviceControlReason>
    </div>
);

type TargetListProps = {
    macroName: string;
    targets: readonly FermenterMacroTarget[];
    chosenPlace: number;
    onRowButton: (place: number, button: HTMLButtonElement | null) => void;
    onChoose: (place: number) => void;
    onChangeTarget: (place: number, target: FermenterMacroTarget) => void;
    onRemove: (place: number) => void;
};

const TargetList = (props: TargetListProps): ReactElement => {
    const { macroName, targets, chosenPlace, onRowButton, onChoose, onChangeTarget, onRemove } = props;
    return (
        <ul aria-label={`${macroName} targets`}>
            {targetRows(targets).map(({ slot, place, target }) => (
                <MacroMoveRow
                    key={slot}
                    target={target}
                    number={place + 1}
                    chosen={place === chosenPlace}
                    buttonRef={(element) => onRowButton(place, element)}
                    onChoose={() => onChoose(place)}
                    onChange={(next) => onChangeTarget(place, next)}
                    onRemove={() => onRemove(place)}
                />
            ))}
        </ul>
    );
};

export const MacroMoves = ({ macroName, targets, chosenRow, onChooseRow, onChange }: MacroMovesProps): ReactElement => {
    const rowFocusRef = useRef<(HTMLButtonElement | null)[]>([]);
    const addRef = useRef<HTMLButtonElement>(null);
    const row = Math.min(chosenRow, targets.length - 1);
    const chosen = targets[row];
    const isFull = targets.length >= MAX_TARGETS_PER_MACRO;

    function addTarget(): void {
        const first = TARGET_PARAMS[0];
        if (isFull || !first) {
            return;
        }
        onChange([...targets, createMacroTarget(first.id)], targets.length);
    }

    function removeTarget(removed: number): void {
        const next = targets.filter((_, index) => index !== removed);
        const nearest = Math.max(0, Math.min(removed, next.length - 1));
        // Rows are known by their place, so the nearest one's button is already there to take focus.
        const focus = next.length === 0 ? addRef.current : rowFocusRef.current[nearest];
        focus?.focus();
        onChange(next, nearest);
    }

    function removeChosenTarget(): void {
        if (chosen) {
            removeTarget(row);
        }
    }

    function changeTarget(changed: number, target: FermenterMacroTarget): void {
        onChange(
            targets.map((entry, index) => (index === changed ? target : entry)),
            changed
        );
    }

    return (
        <div className="@container/moves flex min-w-0 flex-1 flex-col gap-2.5">
            <MovesHeading
                macroName={macroName}
                chosen={chosen}
                isFull={isFull}
                addRef={addRef}
                onRemove={removeChosenTarget}
                onAdd={addTarget}
            />
            {/* The 1px keeps a chosen row's fill off the line round the display, and its focus ring whole. */}
            <div
                className={cn(
                    'daw-screen flex flex-1 flex-col overflow-hidden rounded-[3px] px-px pt-px',
                    FORCED_EDGE_CLASS_NAME
                )}
            >
                {chosen ? (
                    <>
                        <TargetList
                            macroName={macroName}
                            targets={targets}
                            chosenPlace={row}
                            onRowButton={(place, button) => {
                                rowFocusRef.current[place] = button;
                            }}
                            onChoose={onChooseRow}
                            onChangeTarget={changeTarget}
                            onRemove={removeTarget}
                        />
                        {/* The space between the last row and the fields is part of the display. */}
                        <div className="min-h-2 flex-1" />
                        <MacroTargetFields
                            key={`${macroName}-${row}-${String(chosen.target)}`}
                            target={chosen}
                            onChange={(next) => changeTarget(row, next)}
                        />
                    </>
                ) : (
                    <p className="px-2.5 py-2 text-[11px] leading-[15px] text-screen-label">No targets yet.</p>
                )}
            </div>
        </div>
    );
};
