/**
 * One target of the chosen macro. The whole row is one button; in the chosen row its name and curve are also
 * selects, which lie over the button as its siblings.
 */
import { type KeyboardEvent, type ReactElement, type ReactNode, type Ref } from 'react';

import { ChevronDown } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type FermenterMacroCurve, type FermenterMacroTarget } from '../../models/FermenterPatch';

import { createMacroTarget, TARGET_PARAMS, targetLabel } from './macroTargets';
import { formatMacroAmount } from './macroTargetValue';

type MacroMoveRowProps = {
    target: FermenterMacroTarget;
    /** The row's place among the macro's targets, from one. */
    number: number;
    chosen: boolean;
    buttonRef: Ref<HTMLButtonElement>;
    onChoose: () => void;
    onChange: (target: FermenterMacroTarget) => void;
    onRemove: () => void;
};

const CURVE_NAMES: Record<FermenterMacroCurve, string> = { linear: 'Linear', exponential: 'Exponential' };

const SELECT_CLASS_NAME =
    'pointer-events-auto h-full w-full min-w-0 cursor-pointer appearance-none truncate rounded-micro border-0 bg-transparent p-0 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2 [&>option]:bg-popover [&>option]:text-popover-foreground';

/** A select with no box: its arrow shows only under the pointer and on focus. */
const FlatSelect = ({ arrow, children }: { arrow: string; children: ReactNode }): ReactElement => (
    <span className="group/select relative flex h-full min-w-0 flex-1 items-center">
        {children}
        <ChevronDown
            aria-hidden="true"
            className={cn(
                'pointer-events-none absolute size-3 text-screen-label opacity-0 group-focus-within/select:opacity-100 group-hover/select:opacity-100',
                arrow
            )}
        />
    </span>
);

type TargetNameCellProps = {
    paramId: string;
    number: number;
    chosen: boolean;
    onChange: (target: FermenterMacroTarget) => void;
    onKeyDown: (event: KeyboardEvent) => void;
};

const TargetNameCell = ({ paramId, number, chosen, onChange, onKeyDown }: TargetNameCellProps): ReactElement => (
    <span className="flex h-full min-w-0 items-center gap-2 text-text-primary">
        <span aria-hidden="true" className="h-0.5 w-3 shrink-0 rounded-[1px] bg-accent-lavender" />
        {chosen ? (
            <FlatSelect arrow="right-0">
                <select
                    aria-label={`Target ${number}`}
                    value={paramId}
                    onChange={(event) => onChange(createMacroTarget(event.target.value))}
                    onKeyDown={onKeyDown}
                    className={cn(SELECT_CLASS_NAME, 'pr-3.5')}
                >
                    {TARGET_PARAMS.map((param) => (
                        <option key={param.id} value={param.id}>
                            {param.label}
                        </option>
                    ))}
                </select>
            </FlatSelect>
        ) : (
            <span aria-hidden="true" className="truncate">
                {targetLabel(paramId)}
            </span>
        )}
    </span>
);

type CurveCellProps = {
    target: FermenterMacroTarget;
    chosen: boolean;
    onChange: (target: FermenterMacroTarget) => void;
    onKeyDown: (event: KeyboardEvent) => void;
};

const CurveCell = ({ target, chosen, onChange, onKeyDown }: CurveCellProps): ReactElement => {
    if (!chosen) {
        return (
            <span aria-hidden="true" className="text-right text-[11px] text-screen-label">
                {CURVE_NAMES[target.curve]}
            </span>
        );
    }

    return (
        // On the chosen row's fill the label colour is too faint in light, so it takes the target name's there.
        <span className="flex h-full min-w-0 text-[11px] text-screen-label [:root.light_&]:text-text-primary">
            <FlatSelect arrow="left-0">
                <select
                    aria-label="Curve"
                    value={target.curve}
                    onChange={(event) =>
                        onChange({
                            ...target,
                            curve: event.target.value === 'exponential' ? 'exponential' : 'linear',
                        })
                    }
                    onKeyDown={onKeyDown}
                    className={cn(SELECT_CLASS_NAME, 'text-right [text-align-last:right]')}
                >
                    <option value="linear">{CURVE_NAMES.linear}</option>
                    <option value="exponential">{CURVE_NAMES.exponential}</option>
                </select>
            </FlatSelect>
        </span>
    );
};

export const MacroMoveRow = ({
    target,
    number,
    chosen,
    buttonRef,
    onChoose,
    onChange,
    onRemove,
}: MacroMoveRowProps): ReactElement => {
    const paramId = String(target.target);
    const name = targetLabel(paramId);
    const amount = formatMacroAmount(paramId, target.depth);
    const curve = CURVE_NAMES[target.curve];

    function handleKeyDown(event: KeyboardEvent): void {
        if (event.key !== 'Delete' && event.key !== 'Backspace') {
            return;
        }
        // Claimed whether or not it removes, and stopped here: not every listener further out heeds a claim, and
        // none may also delete something in the song.
        event.preventDefault();
        event.stopPropagation();
        const isModified = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
        // A removal has no undo step, so a held key takes one target only.
        if (event.repeat || isModified) {
            return;
        }
        onRemove();
    }

    return (
        <li
            className={cn(
                'relative h-[29px] shrink-0 not-first:shadow-[inset_0_1px_var(--color-screen-grid)]',
                chosen ? 'daw-forced-on bg-choice-fill' : 'hover:bg-choice-fill-hover'
            )}
        >
            <Button
                ref={buttonRef}
                type="button"
                variant="bare"
                size="bare"
                aria-pressed={chosen}
                aria-label={`${name}, ${amount}, ${curve}`}
                onClick={onChoose}
                onKeyDown={handleKeyDown}
                // Forced colours drop the ring and draw an outline, which the display would clip outside the row.
                className="absolute inset-0 focus-visible:ring-inset forced-colors:focus-visible:-outline-offset-2"
            />
            <div className="pointer-events-none relative grid h-full grid-cols-[minmax(0,1fr)_minmax(0,72px)_80px] items-center px-2.5 text-xs leading-[1.3] @min-[20rem]/moves:grid-cols-[minmax(0,1fr)_96px_92px]">
                <TargetNameCell
                    paramId={paramId}
                    number={number}
                    chosen={chosen}
                    onChange={onChange}
                    onKeyDown={handleKeyDown}
                />
                <span
                    aria-hidden="true"
                    className="text-right font-mono whitespace-nowrap tabular-nums text-accent-lavender"
                >
                    {amount}
                </span>
                <CurveCell target={target} chosen={chosen} onChange={onChange} onKeyDown={handleKeyDown} />
            </div>
        </li>
    );
};
