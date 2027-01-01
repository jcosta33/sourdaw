import { Fragment, type ReactElement } from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';

import { type ProofPatch } from '../../models/ProofPatch';
import { ProofChainKnob } from '../components/ProofChainKnob';
import { ProofChainStageKnobs } from '../components/ProofChainStageKnobs';
import {
    ProofDynMiniScreen,
    ProofEqMiniScreen,
    ProofExciterMiniScreen,
    ProofImagerMiniScreen,
    ProofLimiterMiniScreen,
} from '../components/ProofChainStageScreens';
import { ProofChainTapMeter } from '../components/ProofChainTapMeter';
import { type TapPeakPair, formatSignedDb, resolveLimiterTaps } from '../helpers/proofChainStageMath';
import { useProofMeter } from '../hooks/useProofMeter';

import { areDynGrEqual } from './ProofMeterLeaves';
import { MODULE_LABELS, type ProofPatchChange } from './proofPanelModel';

const SILENCE_TAP: TapPeakPair = { peakL: -100, peakR: -100 };

const STAGE_METADATA = [
    { id: 0, label: 'EQ', bypassKey: 'eqBypassed' },
    { id: 1, label: 'Dynamics', bypassKey: 'dynBypassed' },
    { id: 2, label: 'Imager', bypassKey: 'imgBypassed' },
    { id: 3, label: 'Exciter', bypassKey: 'excBypassed' },
    { id: 4, label: 'Limiter', bypassKey: 'limBypassed' },
] as const;

const areTapPeaksEqual = (a: TapPeakPair, b: TapPeakPair): boolean => a.peakL === b.peakL && a.peakR === b.peakR;

const areTapPeakListsEqual = (a: readonly TapPeakPair[], b: readonly TapPeakPair[]): boolean =>
    a.length === b.length &&
    a.every((item, index) => {
        const other = b[index];
        return other !== undefined && areTapPeaksEqual(item, other);
    });

const MoveChevron = ({ direction }: { direction: 'left' | 'right' }): ReactElement => (
    <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="butt"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <path d={direction === 'left' ? 'M9.6 4.4 6 8l3.6 3.6' : 'M6.4 4.4 10 8l-3.6 3.6'} />
    </svg>
);

const ProofChainTapMeterLeaf = ({
    deviceId,
    tapIndex,
    name,
}: {
    deviceId: string;
    tapIndex: number;
    name: string;
}): ReactElement => {
    const peaks = useProofMeter(deviceId, (state) => state.tapPeaks[tapIndex] ?? SILENCE_TAP, areTapPeaksEqual);

    return <ProofChainTapMeter name={name} peakL={peaks.peakL} peakR={peaks.peakR} />;
};

const ProofChainInputLevelsLeaf = ({ deviceId }: { deviceId: string }): ReactElement => {
    const inputLufs = useProofMeter(deviceId, (state) => state.inputLufs);
    const peaks = useProofMeter(deviceId, (state) => state.tapPeaks[0] ?? SILENCE_TAP, areTapPeaksEqual);
    const peakMax = Math.max(peaks.peakL, peaks.peakR);

    return (
        <div className="proof-chain-levels">
            <div>
                <b className="proof-chain-level-value">{formatSignedDb(inputLufs)}</b>
                <span className="proof-cap">LUFS</span>
            </div>
            <div>
                <b className="proof-chain-level-value">{formatSignedDb(peakMax)}</b>
                <span className="proof-cap">dB peak</span>
            </div>
        </div>
    );
};

const ProofChainOutputLevelsLeaf = ({ deviceId }: { deviceId: string }): ReactElement => {
    const outputLufs = useProofMeter(deviceId, (state) => state.outputLufs);
    const truePeakDb = useProofMeter(deviceId, (state) => state.truePeakDb);
    const isDanger = truePeakDb > -1;

    return (
        <div className="proof-chain-levels">
            <div>
                <b className="proof-chain-level-value">{formatSignedDb(outputLufs)}</b>
                <span className="proof-cap">LUFS</span>
            </div>
            <div>
                <b className={cn('proof-chain-level-value', isDanger && 'proof-chain-level-danger')}>
                    {formatSignedDb(truePeakDb)}
                </b>
                <span className="proof-cap">dBTP peak</span>
            </div>
        </div>
    );
};

const ProofDynMiniScreenLeaf = ({
    deviceId,
    crossoverFreqs,
    bypassed,
}: {
    deviceId: string;
    crossoverFreqs: ProofPatch['dynCrossoverFreqs'];
    bypassed: boolean;
}): ReactElement => {
    const dynGr = useProofMeter(deviceId, (state) => state.dynGr, areDynGrEqual);

    return <ProofDynMiniScreen dynGr={dynGr} crossoverFreqs={crossoverFreqs} bypassed={bypassed} />;
};

const ProofImagerMiniScreenLeaf = ({
    deviceId,
    bandWidth,
    autoMonoBass,
}: {
    deviceId: string;
    bandWidth: ProofPatch['imgBandWidth'];
    autoMonoBass: boolean;
}): ReactElement => {
    const correlation = useProofMeter(deviceId, (state) => state.correlation);

    return <ProofImagerMiniScreen bandWidth={bandWidth} autoMonoBass={autoMonoBass} correlation={correlation} />;
};

const ProofLimiterMiniScreenLeaf = ({ deviceId, patch }: { deviceId: string; patch: ProofPatch }): ReactElement => {
    const tapPeaks = useProofMeter(deviceId, (state) => state.tapPeaks, areTapPeakListsEqual);
    const limiterGrDb = useProofMeter(deviceId, (state) => state.limiterGrDb);
    const { before, after } = resolveLimiterTaps({
        chainOrder: patch.chainOrder,
        tapPeaks,
        inputGain: patch.inputGain,
    });

    return (
        <ProofLimiterMiniScreen
            ceiling={patch.limCeiling}
            limiterGrDb={limiterGrDb}
            before={before}
            after={after}
            bypassed={patch.limBypassed}
        />
    );
};

function renderStageScreen({
    moduleIdx,
    deviceId,
    patch,
}: {
    moduleIdx: number;
    deviceId: string;
    patch: ProofPatch;
}): ReactElement {
    if (moduleIdx === 0) {
        return <ProofEqMiniScreen eqBands={patch.eqBands} />;
    }
    if (moduleIdx === 1) {
        return (
            <ProofDynMiniScreenLeaf
                deviceId={deviceId}
                crossoverFreqs={patch.dynCrossoverFreqs}
                bypassed={patch.dynBypassed}
            />
        );
    }
    if (moduleIdx === 2) {
        return (
            <ProofImagerMiniScreenLeaf
                deviceId={deviceId}
                bandWidth={patch.imgBandWidth}
                autoMonoBass={patch.imgAutoMonoBass}
            />
        );
    }
    if (moduleIdx === 3) {
        return <ProofExciterMiniScreen excBands={patch.excBands} />;
    }
    return <ProofLimiterMiniScreenLeaf deviceId={deviceId} patch={patch} />;
}

const ProofChainStage = ({
    moduleIdx,
    slot,
    deviceId,
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onMove,
}: {
    moduleIdx: number;
    slot: number;
    deviceId: string;
    patch: ProofPatch;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
    onMove: (fromIdx: number, direction: -1 | 1) => void;
}): ReactElement => {
    const meta = STAGE_METADATA[moduleIdx];
    if (!meta) {
        throw new TypeError(`Invalid Proof module index: ${moduleIdx}`);
    }
    const bypassed = patch[meta.bypassKey];

    return (
        <section
            role="group"
            aria-label={`${meta.label} stage`}
            className={cn('proof-stage', bypassed && 'proof-stage-off')}
        >
            <div className="proof-stage-header">
                <Button
                    type="button"
                    size="panel"
                    grow
                    className="justify-start px-[10px] text-[12.5px]"
                    aria-pressed={!bypassed}
                    aria-label={`${meta.label} module`}
                    onClick={() => onPatchChange({ key: meta.bypassKey, value: !bypassed })}
                >
                    {meta.label}
                </Button>
                <button
                    type="button"
                    className="proof-stage-mv"
                    disabled={slot === 0}
                    aria-label={`Move ${meta.label} earlier in the chain`}
                    onClick={() => onMove(slot, -1)}
                >
                    <MoveChevron direction="left" />
                </button>
                <button
                    type="button"
                    className="proof-stage-mv"
                    disabled={slot === 4}
                    aria-label={`Move ${meta.label} later in the chain`}
                    onClick={() => onMove(slot, 1)}
                >
                    <MoveChevron direction="right" />
                </button>
            </div>
            <div className="proof-stage-screen">{renderStageScreen({ moduleIdx, deviceId, patch })}</div>
            <div className="proof-stage-knobs">
                <ProofChainStageKnobs
                    moduleIdx={moduleIdx}
                    patch={patch}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
            </div>
        </section>
    );
};

export type ProofChainRowProps = {
    deviceId: string;
    patch: ProofPatch;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
    onChainReorder: (order: ProofPatch['chainOrder']) => void;
};

type ProofChainEndColumnProps = {
    kind: 'input' | 'output';
    deviceId: string;
    gain: number;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
};

const ProofChainEndColumn = ({
    kind,
    deviceId,
    gain,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofChainEndColumnProps): ReactElement => {
    const title = kind === 'input' ? 'Input' : 'Output';
    const knobAriaLabel = kind === 'input' ? 'Input gain' : 'Output gain';
    const displayValue = `${formatSignedDb(gain, { showPlus: true })} dB`;

    return (
        <section className="proof-chain-end" aria-label={title}>
            <h2>{title}</h2>
            {kind === 'input' ? (
                <>
                    <ProofChainInputLevelsLeaf deviceId={deviceId} />
                    <ProofChainKnob
                        caption="Gain"
                        ariaLabel={knobAriaLabel}
                        displayValue={displayValue}
                        value={gain}
                        onChange={(value, isTransient) => onPatchChange({ key: 'inputGain', value, isTransient })}
                        min={GAIN_TRIM_DB.min}
                        max={GAIN_TRIM_DB.max}
                        step={0.5}
                        defaultValue={0}
                        bipolar
                        gestureOwner={gestureOwner}
                        gestureAuthority={gestureAuthority}
                    />
                </>
            ) : (
                <>
                    <ProofChainOutputLevelsLeaf deviceId={deviceId} />
                    <ProofChainKnob
                        caption="Gain"
                        ariaLabel={knobAriaLabel}
                        displayValue={displayValue}
                        value={gain}
                        onChange={(value, isTransient) => onPatchChange({ key: 'outputGain', value, isTransient })}
                        min={GAIN_TRIM_DB.min}
                        max={GAIN_TRIM_DB.max}
                        step={0.5}
                        defaultValue={0}
                        bipolar
                        gestureOwner={gestureOwner}
                        gestureAuthority={gestureAuthority}
                    />
                </>
            )}
        </section>
    );
};

/** Proof's Chain row: Input column, 5 reorderable modules, mini screens, knobs, tap meters, and Output column. */
export const ProofChainRow = ({
    deviceId,
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onChainReorder,
}: ProofChainRowProps): ReactElement => {
    const chainOrderLabelId = `${deviceId}-chain-order-label`;
    const orderNames = patch.chainOrder.map((moduleIdx) => MODULE_LABELS[moduleIdx] ?? 'module').join(', ');

    const moveModule = (fromIdx: number, direction: -1 | 1): void => {
        const toIdx = fromIdx + direction;
        if (toIdx < 0 || toIdx >= 5) {
            return;
        }
        const nextOrder: [number, number, number, number, number] = [...patch.chainOrder];
        const moved = nextOrder[fromIdx];
        const displaced = nextOrder[toIdx];
        if (moved === undefined || displaced === undefined) {
            return;
        }
        nextOrder[fromIdx] = displaced;
        nextOrder[toIdx] = moved;
        onChainReorder(nextOrder);
    };

    return (
        <div className="proof-chain-scroll relative">
            <span id={chainOrderLabelId} className="sr-only">
                Signal Chain Order
            </span>
            <span className="sr-only" role="status" aria-live="polite">
                {`Signal chain order: ${orderNames}`}
            </span>
            <div className="proof-chain" role="group" aria-labelledby={chainOrderLabelId}>
                <ProofChainTapMeterLeaf deviceId={deviceId} tapIndex={0} name="In" />
                <ProofChainEndColumn
                    kind="input"
                    deviceId={deviceId}
                    gain={patch.inputGain}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
                <div className="proof-vr" aria-hidden="true" />
                {patch.chainOrder.map((moduleIdx, slot) => {
                    const label = MODULE_LABELS[moduleIdx] ?? 'module';
                    return (
                        <Fragment key={moduleIdx}>
                            <ProofChainStage
                                moduleIdx={moduleIdx}
                                slot={slot}
                                deviceId={deviceId}
                                patch={patch}
                                gestureOwner={gestureOwner}
                                gestureAuthority={gestureAuthority}
                                onPatchChange={onPatchChange}
                                onMove={moveModule}
                            />
                            <ProofChainTapMeterLeaf deviceId={deviceId} tapIndex={slot + 1} name={`After ${label}`} />
                        </Fragment>
                    );
                })}
                <ProofChainEndColumn
                    kind="output"
                    deviceId={deviceId}
                    gain={patch.outputGain}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
            </div>
        </div>
    );
};
