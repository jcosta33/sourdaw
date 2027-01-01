import { type ReactElement } from 'react';

import { DawSegmentGroup } from '#/components/daw/DawSegmentGroup';
import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import {
    DEFAULT_PATCH,
    PROOF_PATCH_RANGES,
    type DitherMode,
    type ProofPatch,
    type ProofPatchEdit,
} from '../../models/ProofPatch';
import { formatLoudnessValue } from '../helpers/proofChainLoudnessMath';
import { formatSignedDb, type TapPeakPair } from '../helpers/proofChainStageMath';
import { DITHER_BITS_OFF_TOOLTIP, LIMITER_MAIN_HEIGHT, LIMITER_MAIN_HEIGHT_ALERT } from '../helpers/proofLimiterMath';

import { ProofChainTapMeter } from './ProofChainTapMeter';
import { ProofDitherScreen, ProofLimiterMainScreen } from './ProofLimiterScreens';

export type ProofLimiterTabProps = {
    patch: ProofPatch;
    limiterGrDb: number;
    truePeakDb: number;
    beforeTap: TapPeakPair;
    afterTap: TapPeakPair;
    hasAlert: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
    onLookaheadCancel?: () => void;
};

const DITHER_OPTIONS: ReadonlyArray<{ value: DitherMode; label: string }> = [
    { value: 'off', label: 'Off' },
    { value: 'tpdf', label: 'TPDF' },
    { value: 'noise_shaped', label: 'Noise shaped' },
];

const BITS_OPTIONS = [
    { value: '16', label: '16' },
    { value: '24', label: '24' },
] as const;

type LimiterKnobsProps = {
    patch: ProofPatch;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
    onLookaheadCancel?: () => void;
};

const LimiterKnobsRow = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onLookaheadCancel,
}: LimiterKnobsProps): ReactElement => {
    const knobArcColor = patch.limBypassed ? 'var(--proof-quiet)' : 'var(--proof-dev)';
    const ceilingText = `${formatSignedDb(patch.limCeiling)} dBTP`;
    const lookaheadText = `${patch.limLookahead.toFixed(1)} ms`;
    const releaseText = `${Math.round(patch.limRelease)} ms`;

    return (
        <div className="proof-lim-knobs">
            <div className="proof-kn proof-kn-big">
                <RotaryKnob
                    value={patch.limCeiling}
                    onChange={(value, isTransient) => onPatchChange({ key: 'limCeiling', value, isTransient })}
                    min={PROOF_PATCH_RANGES.limCeiling[0]}
                    max={PROOF_PATCH_RANGES.limCeiling[1]}
                    step={0.1}
                    defaultValue={DEFAULT_PATCH.limCeiling}
                    size="panel-lg"
                    arcColor={knobArcColor}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    aria-label="Limiter ceiling"
                    aria-valuetext={ceilingText}
                />
                <span className="proof-kn-cap">Ceiling</span>
                <span className="proof-kn-val">{ceilingText}</span>
            </div>
            <div className="proof-kn">
                <RotaryKnob
                    value={patch.limLookahead}
                    onChange={(value, isTransient) => onPatchChange({ key: 'limLookahead', value, isTransient })}
                    onGestureCancel={onLookaheadCancel}
                    min={PROOF_PATCH_RANGES.limLookahead[0]}
                    max={PROOF_PATCH_RANGES.limLookahead[1]}
                    step={0.5}
                    defaultValue={DEFAULT_PATCH.limLookahead}
                    size="panel"
                    arcColor={knobArcColor}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    aria-label="Limiter lookahead"
                    aria-valuetext={lookaheadText}
                />
                <span className="proof-kn-cap">Lookahead</span>
                <span className="proof-kn-val">{lookaheadText}</span>
            </div>
            <div className="proof-kn">
                <RotaryKnob
                    value={patch.limRelease}
                    onChange={(value, isTransient) => onPatchChange({ key: 'limRelease', value, isTransient })}
                    min={PROOF_PATCH_RANGES.limRelease[0]}
                    max={PROOF_PATCH_RANGES.limRelease[1]}
                    step={1}
                    defaultValue={DEFAULT_PATCH.limRelease}
                    size="panel"
                    arcColor={knobArcColor}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    aria-label="Limiter release"
                    aria-valuetext={releaseText}
                />
                <span className="proof-kn-cap">Release</span>
                <span className="proof-kn-val">{releaseText}</span>
            </div>
        </div>
    );
};

type LimiterControlsProps = LimiterKnobsProps & {
    limiterGrDb: number;
    truePeakDb: number;
    beforeTap: TapPeakPair;
    afterTap: TapPeakPair;
};

const LimiterControlsColumn = ({
    patch,
    limiterGrDb,
    truePeakDb,
    beforeTap,
    afterTap,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onLookaheadCancel,
}: LimiterControlsProps): ReactElement => {
    let effectiveGr = 0;
    if (!patch.limBypassed && Number.isFinite(limiterGrDb)) {
        effectiveGr = Math.abs(limiterGrDb);
    }
    const isTruePeakDanger = Number.isFinite(truePeakDb) && truePeakDb > -1;
    const beforePeak = Math.max(beforeTap.peakL, beforeTap.peakR);
    const afterPeak = Math.max(afterTap.peakL, afterTap.peakR);

    return (
        <section className="proof-lim-left" aria-label="Limiter">
            <h2>Reduction</h2>
            <div className="proof-big56 proof-lim-big">
                {formatSignedDb(effectiveGr)}
                <small>dB</small>
            </div>
            <dl className="proof-lim-dl">
                <div>
                    <dt>True peak</dt>
                    <dd className={cn(isTruePeakDanger && 'proof-lim-danger')}>
                        {`${formatLoudnessValue(truePeakDb)} dBTP`}
                    </dd>
                </div>
                <div>
                    <dt>Before</dt>
                    <dd>{`${formatSignedDb(beforePeak, { showPlus: true })} dB`}</dd>
                </div>
                <div>
                    <dt>After</dt>
                    <dd>{`${formatSignedDb(afterPeak, { showPlus: true })} dB`}</dd>
                </div>
            </dl>
            <div className="proof-hr" aria-hidden="true" />
            <LimiterKnobsRow
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
                onLookaheadCancel={onLookaheadCancel}
            />
        </section>
    );
};

/**
 * Proof's redesigned Limiter tab: Reduction readout, 3 limiter knobs, Before/After tap meters,
 * Limiting & Dither screens.
 */
export const ProofLimiterTab = ({
    patch,
    limiterGrDb,
    truePeakDb,
    beforeTap,
    afterTap,
    hasAlert,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onLookaheadCancel,
}: ProofLimiterTabProps): ReactElement => {
    const topHeight = hasAlert ? LIMITER_MAIN_HEIGHT_ALERT : LIMITER_MAIN_HEIGHT;
    const bitsTooltip = patch.ditherMode === 'off' ? DITHER_BITS_OFF_TOOLTIP : undefined;

    return (
        <div className={cn('proof-tab-main', patch.limBypassed && 'proof-tab-off')}>
            <div className="proof-lim-top" style={{ height: topHeight }}>
                <LimiterControlsColumn
                    patch={patch}
                    limiterGrDb={limiterGrDb}
                    truePeakDb={truePeakDb}
                    beforeTap={beforeTap}
                    afterTap={afterTap}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                    onLookaheadCancel={onLookaheadCancel}
                />
                <div className="proof-lim-right">
                    <ProofChainTapMeter name="Before the limiter" peakL={beforeTap.peakL} peakR={beforeTap.peakR} />
                    <ProofLimiterMainScreen
                        ceilingDb={patch.limCeiling}
                        lookaheadMs={patch.limLookahead}
                        releaseMs={patch.limRelease}
                        hasAlert={hasAlert}
                    />
                    <ProofChainTapMeter name="After the limiter" peakL={afterTap.peakL} peakR={afterTap.peakR} />
                </div>
            </div>
            <div className="proof-hr" aria-hidden="true" />
            <div className="proof-lim-bottom">
                <section className="proof-lim-dither" aria-label="Dither">
                    <h2 className="proof-lim-dither-h2">Dither</h2>
                    <DawSegmentGroup
                        label="Dither"
                        fit="content"
                        options={DITHER_OPTIONS}
                        value={patch.ditherMode}
                        onChange={(value) => onPatchChange({ key: 'ditherMode', value, isTransient: false })}
                    />
                    <h2 className="proof-lim-bits-h2">Bits</h2>
                    <div title={bitsTooltip}>
                        <DawSegmentGroup
                            label="Bits"
                            fit="content"
                            options={BITS_OPTIONS}
                            value={String(patch.ditherBits)}
                            onChange={(value) =>
                                onPatchChange({ key: 'ditherBits', value: Number(value), isTransient: false })
                            }
                        />
                    </div>
                </section>
                <ProofDitherScreen mode={patch.ditherMode} bits={patch.ditherBits} />
            </div>
        </div>
    );
};
