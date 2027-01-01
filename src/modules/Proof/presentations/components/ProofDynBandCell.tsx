import { type ReactElement } from 'react';

import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import { DEFAULT_PATCH, PROOF_PATCH_RANGES } from '../../models/ProofPatch';
import {
    DYN_BAND_NAMES,
    DYN_BAND_TOKENS,
    DYN_STEP_DURATION_MS,
    DYN_STEP_MAX_GR_DB,
    DYN_STEP_OFF_MS,
    DYN_STEP_ON_MS,
    DYN_TIMING_HEIGHT,
    DYN_TIMING_WIDTH,
    type ProofDynBand,
    type ProofDynBandField,
    buildSvgPolylinePath,
    computeBandStepResponse,
    formatDynDb,
    formatDynMs,
    formatDynRatio,
    formatDynReduction,
} from '../helpers/proofDynamicsMath';

export type ProofDynBandCellProps = {
    bandIndex: number;
    band: ProofDynBand;
    grDb: number;
    bypassed: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onBandChange: (edit: {
        bandIndex: number;
        field: ProofDynBandField;
        value: number;
        isTransient?: boolean;
    }) => void;
};

type BandKnobProps = {
    caption: string;
    displayValue: string;
    value: number;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    arcColor: string;
    ariaLabel: string;
    big?: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onChange: (value: number, isTransient?: boolean) => void;
};

const BandKnob = ({
    caption,
    displayValue,
    value,
    min,
    max,
    step,
    defaultValue,
    arcColor,
    ariaLabel,
    big = false,
    gestureOwner,
    gestureAuthority,
    onChange,
}: BandKnobProps): ReactElement => (
    <div className={cn('proof-kn', big ? 'proof-kn-big' : 'proof-dyn-kn')}>
        <RotaryKnob
            value={value}
            onChange={onChange}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            size={big ? 'panel-lg' : 'panel'}
            arcColor={arcColor}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            aria-label={ariaLabel}
            aria-valuetext={displayValue}
        />
        <span className="proof-kn-cap">{caption}</span>
        <span className="proof-kn-val">{displayValue}</span>
    </div>
);

type StepTimingScreenProps = {
    bandName: string;
    band: ProofDynBand;
    bandColor: string;
};

const StepTimingScreen = ({ bandName, band, bandColor }: StepTimingScreenProps): ReactElement => {
    const plotHeight = DYN_TIMING_HEIGHT - 21;
    const xFromMs = (ms: number): number => (ms * DYN_TIMING_WIDTH) / DYN_STEP_DURATION_MS;
    const yFromGr = (grDb: number): number => 1 + (-grDb * (plotHeight - 1)) / DYN_STEP_MAX_GR_DB;

    const response = computeBandStepResponse(band);
    const allPoints: Array<readonly [number, number]> = response.map((point) => [
        xFromMs(point.t),
        yFromGr(point.grDb),
    ]);
    const activePoints = allPoints.slice(DYN_STEP_ON_MS * 2, DYN_STEP_OFF_MS * 2 + 1);

    const toneLeft = xFromMs(DYN_STEP_ON_MS);
    const toneRight = xFromMs(DYN_STEP_OFF_MS);
    const gridPath = [
        `M${xFromMs(100)} 0V${plotHeight}`,
        `M${xFromMs(200)} 0V${plotHeight}`,
        `M26 ${yFromGr(-6)}H${DYN_TIMING_WIDTH}`,
        `M26 ${yFromGr(-12)}H${DYN_TIMING_WIDTH}`,
    ].join('');
    const activePath = `${buildSvgPolylinePath(activePoints)}V${plotHeight}H${toneLeft}Z`;
    const curvePath = buildSvgPolylinePath(allPoints);
    const areaPath = `${curvePath}L${DYN_TIMING_WIDTH} 0H0Z`;

    return (
        <div className="proof-dyn-timing-screen">
            <svg
                width={DYN_TIMING_WIDTH}
                height={DYN_TIMING_HEIGHT}
                role="img"
                aria-label={`${bandName}: reduction during and after a tone of −6 dB, 300 ms`}
            >
                <g className="proof-dyn-ink">
                    <path d={gridPath} stroke="var(--proof-grid)" />
                    <path d={activePath} fill={bandColor} opacity="0.2" />
                    <path d={areaPath} fill="var(--proof-over)" opacity="0.22" />
                    <path d={curvePath} fill="none" stroke="var(--proof-over)" strokeWidth="1.6" />
                    <path d={`M0 ${plotHeight + 0.5}H${DYN_TIMING_WIDTH}`} stroke="var(--proof-axis)" />
                    <path d={`M${toneLeft} ${plotHeight - 1}H${toneRight}v3H${toneLeft}z`} fill={bandColor} />
                </g>
                <text x={6} y={yFromGr(-6) + 4} style={{ fill: 'var(--color-text-secondary)' }}>
                    −6
                </text>
                <text x={6} y={yFromGr(-12) + 4} style={{ fill: 'var(--color-text-secondary)' }}>
                    −12
                </text>
                <text x={8} y={DYN_TIMING_HEIGHT - 6}>
                    0
                </text>
                <text x={DYN_TIMING_WIDTH - 8} y={DYN_TIMING_HEIGHT - 6} textAnchor="end">
                    300 ms
                </text>
            </svg>
        </div>
    );
};

type BandKnobsProps = {
    bandName: string;
    band: ProofDynBand;
    defaultBand: ProofDynBand | undefined;
    arcColor: string;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onFieldChange: (field: ProofDynBandField, value: number, isTransient?: boolean) => void;
};

const BandKnobs = ({
    bandName,
    band,
    defaultBand,
    arcColor,
    gestureOwner,
    gestureAuthority,
    onFieldChange,
}: BandKnobsProps): ReactElement => (
    <>
        <BandKnob
            caption="Threshold"
            displayValue={`${formatDynDb(band.threshold)} dB`}
            value={band.threshold}
            min={PROOF_PATCH_RANGES.dynBand.threshold[0]}
            max={PROOF_PATCH_RANGES.dynBand.threshold[1]}
            step={0.5}
            defaultValue={defaultBand?.threshold ?? -20}
            arcColor={arcColor}
            ariaLabel={`Dynamics ${bandName} threshold`}
            big
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onChange={(value, isTransient) => onFieldChange('threshold', value, isTransient)}
        />
        <BandKnob
            caption="Ratio"
            displayValue={formatDynRatio(band.ratio)}
            value={band.ratio}
            min={PROOF_PATCH_RANGES.dynBand.ratio[0]}
            max={PROOF_PATCH_RANGES.dynBand.ratio[1]}
            step={0.5}
            defaultValue={defaultBand?.ratio ?? 2}
            arcColor={arcColor}
            ariaLabel={`Dynamics ${bandName} ratio`}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onChange={(value, isTransient) => onFieldChange('ratio', value, isTransient)}
        />
        <BandKnob
            caption="Attack"
            displayValue={formatDynMs(band.attack)}
            value={band.attack}
            min={PROOF_PATCH_RANGES.dynBand.attack[0]}
            max={PROOF_PATCH_RANGES.dynBand.attack[1]}
            step={1}
            defaultValue={defaultBand?.attack ?? 10}
            arcColor={arcColor}
            ariaLabel={`Dynamics ${bandName} attack`}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onChange={(value, isTransient) => onFieldChange('attack', value, isTransient)}
        />
        <BandKnob
            caption="Release"
            displayValue={formatDynMs(band.release)}
            value={band.release}
            min={PROOF_PATCH_RANGES.dynBand.release[0]}
            max={PROOF_PATCH_RANGES.dynBand.release[1]}
            step={1}
            defaultValue={defaultBand?.release ?? 100}
            arcColor={arcColor}
            ariaLabel={`Dynamics ${bandName} release`}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onChange={(value, isTransient) => onFieldChange('release', value, isTransient)}
        />
    </>
);

/** Single Dynamics band cell: live GR readout, Threshold/Ratio/Attack/Release knobs, and 300 ms step screen. */
export const ProofDynBandCell = ({
    bandIndex,
    band,
    grDb,
    bypassed,
    gestureOwner,
    gestureAuthority,
    onBandChange,
}: ProofDynBandCellProps): ReactElement => {
    const bandName = DYN_BAND_NAMES[bandIndex] ?? `Band ${bandIndex + 1}`;
    const bandColor = DYN_BAND_TOKENS[bandIndex] ?? DYN_BAND_TOKENS[0];
    const arcColor = bypassed ? 'var(--proof-quiet)' : bandColor;
    const defaultBand = DEFAULT_PATCH.dynBands[bandIndex];

    return (
        <section className="proof-dyn-cell" aria-label={`Dynamics ${bandName} band`}>
            <div className="proof-dyn-nm2">
                <h2>{bandName}</h2>
                <b>{formatDynReduction(grDb, bypassed)}</b>
                <span className="proof-kn-cap">dB reduction</span>
            </div>
            <BandKnobs
                bandName={bandName}
                band={band}
                defaultBand={defaultBand}
                arcColor={arcColor}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onFieldChange={(field, value, isTransient) => onBandChange({ bandIndex, field, value, isTransient })}
            />
            <StepTimingScreen bandName={bandName} band={band} bandColor={bandColor} />
        </section>
    );
};
