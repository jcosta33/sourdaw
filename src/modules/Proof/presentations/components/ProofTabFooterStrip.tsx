import { type KeyboardEvent, type ReactElement, useRef, useState } from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { cn } from '#/utils/Styles/cn';
import { DEVICE_EDITOR_SELECTOR } from '#/utils/UI/isDeviceEditorControlTarget';

import { type ProofTarget } from '../../models/ProofPatch';
import {
    PROOF_LOUDNESS_TARGETS,
    formatLoudnessRange,
    formatLoudnessValue,
    formatTargetLufsValue,
} from '../helpers/proofChainLoudnessMath';
import { formatCorrelation, formatSignedDb } from '../helpers/proofChainStageMath';

export type ProofTabFooterStripProps = {
    inputLufs: number;
    outputLufs: number;
    truePeakDb: number;
    integratedLufs: number;
    shortTermLufs: number;
    lra: number;
    correlation: number;
    reductionDb: number;
    target: ProofTarget;
    targetLufs: number;
    alertText: string | null;
    onSelectTarget: (target: ProofTarget) => void;
    onResetLoudness: () => void;
};

type ReadingItemProps = {
    label: string;
    value: string;
    danger?: boolean;
};

const ReadingItem = ({ label, value, danger = false }: ReadingItemProps): ReactElement => (
    <span className="proof-rd">
        {label}
        <b className={cn(danger && 'proof-strip-danger')}>{value}</b>
    </span>
);

function getNextTargetIndex(key: string, currentIndex: number, count: number): number | null {
    if (key === 'ArrowDown' || key === 'ArrowRight') {
        return (currentIndex + 1) % count;
    }
    if (key === 'ArrowUp' || key === 'ArrowLeft') {
        return (currentIndex - 1 + count) % count;
    }
    if (key === 'Home') {
        return 0;
    }
    if (key === 'End') {
        return count - 1;
    }
    return null;
}

type IntegratedMenuProps = {
    integratedLufs: number;
    target: ProofTarget;
    targetLufs: number;
    onSelectTarget: (target: ProofTarget) => void;
    onResetLoudness: () => void;
};

type IntegratedMenuContentProps = {
    target: ProofTarget;
    targetLufs: number;
    onSelectTarget: (target: ProofTarget) => void;
    onResetLoudness: () => void;
    onClose: () => void;
};

const IntegratedMenuContent = ({
    target,
    targetLufs,
    onSelectTarget,
    onResetLoudness,
    onClose,
}: IntegratedMenuContentProps): ReactElement => {
    const radioListRef = useRef<Array<HTMLButtonElement | null>>([]);

    const handleTargetKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
        const nextIndex = getNextTargetIndex(event.key, index, PROOF_LOUDNESS_TARGETS.length);
        if (nextIndex === null) {
            return;
        }
        event.preventDefault();
        radioListRef.current[nextIndex]?.focus();
    };

    return (
        <>
            <div role="radiogroup" aria-label="Target" className="flex flex-col">
                {PROOF_LOUDNESS_TARGETS.map((item, index) => (
                    <button
                        key={item.id}
                        ref={(node) => {
                            radioListRef.current[index] = node;
                        }}
                        type="button"
                        role="radio"
                        aria-checked={target === item.id}
                        className="proof-strip-target-row"
                        onClick={() => {
                            onSelectTarget(item.id);
                            onClose();
                        }}
                        onKeyDown={(event) => handleTargetKeyDown(event, index)}
                    >
                        <span>{item.label}</span>
                        <span>{formatTargetLufsValue(item.lufs)}</span>
                    </button>
                ))}
                {target === 'custom' ? (
                    <div className="proof-strip-custom-row">
                        <span>Custom</span>
                        <span>{`${formatTargetLufsValue(targetLufs)} LUFS`}</span>
                    </div>
                ) : null}
            </div>
            <hr aria-hidden="true" className="proof-strip-divider" />
            <button
                type="button"
                className="proof-strip-reset"
                title="Resets Integrated, Peak and LRA"
                onClick={() => {
                    onResetLoudness();
                    onClose();
                }}
            >
                Reset loudness
            </button>
        </>
    );
};

const IntegratedTargetPopover = ({
    integratedLufs,
    target,
    targetLufs,
    onSelectTarget,
    onResetLoudness,
}: IntegratedMenuProps): ReactElement => {
    const [isOpen, setIsOpen] = useState(false);
    const [belongsToDeviceEditor, setBelongsToDeviceEditor] = useState(false);
    const triggerRef = useRef<HTMLButtonElement>(null);

    const handleOpenChange = (open: boolean): void => {
        setBelongsToDeviceEditor(open && Boolean(triggerRef.current?.closest(DEVICE_EDITOR_SELECTOR)));
        setIsOpen(open);
    };

    return (
        <Popover open={isOpen} onOpenChange={handleOpenChange}>
            <PopoverTrigger asChild>
                <button
                    ref={triggerRef}
                    type="button"
                    className="proof-rd proof-strip-integrated"
                    aria-haspopup="menu"
                    aria-label="Integrated, target and reset"
                >
                    Integrated
                    <b>{`${formatLoudnessValue(integratedLufs)} LUFS`}</b>
                    <svg
                        width="12"
                        height="12"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.2"
                        strokeLinecap="butt"
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <path d="M4.5 6.5 8 10l3.5-3.5" />
                    </svg>
                </button>
            </PopoverTrigger>
            <PopoverContent
                align="center"
                side="top"
                sideOffset={6}
                aria-label="Integrated, target and reset"
                data-device-editor-popover={belongsToDeviceEditor ? '' : undefined}
                className="w-[178px] p-1.5"
            >
                <IntegratedMenuContent
                    target={target}
                    targetLufs={targetLufs}
                    onSelectTarget={onSelectTarget}
                    onResetLoudness={onResetLoudness}
                    onClose={() => setIsOpen(false)}
                />
            </PopoverContent>
        </Popover>
    );
};

/** Shared 42px footer strip (and optional 28px loudness alert line) for Proof's six non-Chain tabs. */
export const ProofTabFooterStrip = ({
    inputLufs,
    outputLufs,
    truePeakDb,
    integratedLufs,
    shortTermLufs,
    lra,
    correlation,
    reductionDb,
    target,
    targetLufs,
    alertText,
    onSelectTarget,
    onResetLoudness,
}: ProofTabFooterStripProps): ReactElement => {
    const isTruePeakDanger = Number.isFinite(truePeakDb) && truePeakDb > -1;
    let safeReduction = 0;
    if (Number.isFinite(reductionDb)) {
        safeReduction = Math.max(0, reductionDb);
    }

    return (
        <>
            {alertText !== null ? (
                <p className="proof-warn" role="alert" aria-live="polite">
                    {alertText}
                </p>
            ) : null}
            <footer className="proof-strip" aria-label="Readings">
                <ReadingItem label="Input" value={`${formatLoudnessValue(inputLufs)} LUFS`} />
                <ReadingItem label="Output" value={`${formatLoudnessValue(outputLufs)} LUFS`} />
                <ReadingItem
                    label="True peak"
                    value={`${formatLoudnessValue(truePeakDb)} dBTP`}
                    danger={isTruePeakDanger}
                />
                <IntegratedTargetPopover
                    integratedLufs={integratedLufs}
                    target={target}
                    targetLufs={targetLufs}
                    onSelectTarget={onSelectTarget}
                    onResetLoudness={onResetLoudness}
                />
                <ReadingItem label="Short-term" value={`${formatLoudnessValue(shortTermLufs)} LUFS`} />
                <ReadingItem label="Range" value={`${formatLoudnessRange(lra)} LU`} />
                <ReadingItem label="Correlation" value={formatCorrelation(correlation)} />
                <ReadingItem label="Reduction" value={`${formatSignedDb(safeReduction)} dB`} />
            </footer>
        </>
    );
};
