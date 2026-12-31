import { type ReactElement, useId } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { ValueField } from '#/components/daw/ValueField';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { keepFocusInDeviceWindow } from '#/utils/UI/keepFocusInDeviceWindow';

import { type GlutenPatch, type GlutenTopology } from '../../models/GlutenPatch';
import { glutenBlendStage, glutenStageTwoOptionGate } from '../../models/GlutenTopologyGating';
import { TOPOLOGIES, TOPOLOGY_META } from '../helpers/glutenTypeAndStyle';

/**
 * The second compressor the first one feeds: which type, and how much of it. The menu shows what is running, so a
 * stored type at 0%, or one matching the first, reads Nothing.
 */
export const GlutenThenInto = ({
    patch,
    onChoose,
    onAmountChange,
    onAmountPreview,
    onAmountPreviewCancel,
    savedStage,
}: {
    patch: GlutenPatch;
    /** A type, or null for no second stage. */
    onChoose: (topology: GlutenTopology | null) => void;
    /** 0 to 1, as the patch stores it. */
    onAmountChange: (amount: number) => void;
    /** The amount while it is being dragged, to be heard and not yet written. */
    onAmountPreview: (amount: number) => void;
    /** A previewed drag ended without a write. */
    onAmountPreviewCancel: () => void;
    /** Names the second stage the project holds, so a drag ends when it is rewritten under it. */
    savedStage: string;
}): ReactElement => {
    const selectId = useId();
    const running = glutenBlendStage(patch);
    const firstStageReason = glutenStageTwoOptionGate({ patch, option: patch.topology }).explanation;

    return (
        <div
            className={cn(
                'flex w-full shrink-0 items-center gap-2 @[510px]:w-auto',
                running !== null && 'sticky top-0 z-10 bg-surface-base'
            )}
        >
            <label htmlFor={selectId} className="text-[11px] whitespace-nowrap text-text-tertiary">
                Then into
            </label>
            <DeviceControlReason reason={firstStageReason}>
                {(reasonId) => (
                    <DawCompactSelect
                        id={selectId}
                        size="panel"
                        className={FORCED_EDGE_CLASS_NAME}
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
            </DeviceControlReason>
            {running === null ? null : (
                <div ref={keepFocusInDeviceWindow} className="contents">
                    <ValueField
                        ariaLabel="Second stage amount"
                        size="panel"
                        // Without float noise, and keeping a saved fraction.
                        value={Number((patch.blendAmount * 100).toPrecision(12))}
                        // Nothing in the menu is the way to off, so the field never takes its own stage away.
                        min={1}
                        max={100}
                        step={1}
                        fineStep={1}
                        unit="%"
                        // One drag is one edit, so it writes on release.
                        commitMode="release"
                        onPreview={(percent) => onAmountPreview(percent / 100)}
                        onPreviewCancel={onAmountPreviewCancel}
                        dragBasis={savedStage}
                        onChange={(percent) => onAmountChange(percent / 100)}
                        onReset={() => onAmountChange(1)}
                    />
                </div>
            )}
        </div>
    );
};
