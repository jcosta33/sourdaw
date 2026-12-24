import { type ReactElement, useId, useRef } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { ValueField } from '#/components/daw/ValueField';

import { type GlutenPatch, type GlutenTopology } from '../../models/GlutenPatch';
import { glutenBlendStage, glutenStageTwoOptionGate } from '../../models/GlutenTopologyGating';
import { TOPOLOGIES, TOPOLOGY_META } from '../helpers/glutenTypeAndStyle';

import { GlutenControlReason } from './GlutenControlReason';

/**
 * The second compressor the first one feeds: which type, and how much of it. The menu shows what is running, so a
 * stored type at 0%, or one matching the first, reads Nothing.
 */
export const GlutenThenInto = ({
    patch,
    onChoose,
    onAmountChange,
}: {
    patch: GlutenPatch;
    /** A type, or null for no second stage. */
    onChoose: (topology: GlutenTopology | null) => void;
    /** 0 to 1, as the patch stores it. */
    onAmountChange: (amount: number) => void;
}): ReactElement => {
    const selectId = useId();
    const selectRef = useRef<HTMLSelectElement>(null);
    const running = glutenBlendStage(patch);
    const firstStageReason = glutenStageTwoOptionGate({ patch, option: patch.topology }).explanation;

    function changeAmount(percent: number): void {
        // The field leaves with the stage, so focus moves to the menu before it goes.
        if (percent === 0) {
            selectRef.current?.focus();
        }
        onAmountChange(percent / 100);
    }

    return (
        <div className="flex shrink-0 items-center gap-2">
            <label htmlFor={selectId} className="text-[11px] whitespace-nowrap text-text-tertiary">
                Then into
            </label>
            <GlutenControlReason reason={firstStageReason}>
                {(reasonId) => (
                    <DawCompactSelect
                        ref={selectRef}
                        id={selectId}
                        size="panel"
                        aria-describedby={reasonId}
                        value={running ?? ''}
                        onChange={(event) => {
                            const value = event.currentTarget.value;
                            onChoose(TOPOLOGIES.find((topology) => topology === value) ?? null);
                        }}
                    >
                        <option value="">Nothing</option>
                        {TOPOLOGIES.map((topology) => (
                            <option key={topology} value={topology} disabled={topology === patch.topology}>
                                {TOPOLOGY_META[topology].label}
                            </option>
                        ))}
                    </DawCompactSelect>
                )}
            </GlutenControlReason>
            {running === null ? null : (
                <ValueField
                    ariaLabel="Second stage amount"
                    size="panel"
                    value={Math.round(patch.blendAmount * 100)}
                    min={0}
                    max={100}
                    step={1}
                    unit="%"
                    // One drag is one edit, so it writes on release.
                    commitMode="release"
                    onChange={changeAmount}
                    onReset={() => changeAmount(0)}
                />
            )}
        </div>
    );
};
