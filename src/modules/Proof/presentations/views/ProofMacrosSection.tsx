import { type ReactElement } from 'react';

import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { getLinkedBandValues } from '../../models/LinkedBandValues';
import { PROOF_PATCH_RANGES, type ProofPatch } from '../../models/ProofPatch';

import { ProofTapMeter } from './ProofMeterLeaves';
import { MODULE_COLORS, MODULE_LABELS, type ProofPatchChange } from './proofPanelModel';

// ── Macros ───────────────────────────────────────────────────────────

const PROOF_BYPASS_KEYS = ['eqBypassed', 'dynBypassed', 'imgBypassed', 'excBypassed', 'limBypassed'] as const;
type ProofBypassKey = (typeof PROOF_BYPASS_KEYS)[number];

type ProofMacroControlProps = {
    patch: ProofPatch;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
};

type ProofMacroStagesProps = ProofMacroControlProps & { deviceId: string };

const ProofMacroDynamicsControl = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofMacroControlProps): ReactElement => (
    <KnobColumn
        label="Dynamics"
        sublabel="Threshold"
        value={patch.dynBands[0]?.threshold ?? -20}
        gestureOwner={gestureOwner}
        gestureAuthority={gestureAuthority}
        onChange={(value, isTransient) => {
            // Macro move: every band shifts by the same offset, so
            // the preset's band-to-band threshold tilt survives.
            const thresholds = getLinkedBandValues({
                values: patch.dynBands.map((band) => band.threshold),
                representativeIndex: 0,
                requestedValue: value,
                min: PROOF_PATCH_RANGES.dynBand.threshold[0],
                max: PROOF_PATCH_RANGES.dynBand.threshold[1],
            });
            const bands = patch.dynBands.map((band, bandIndex) => ({
                ...band,
                threshold: thresholds[bandIndex] ?? band.threshold,
            }));
            onPatchChange({
                key: 'dynBands',
                value: bands,
                changedParams: bands.flatMap((band, bandIndex) =>
                    patch.dynBands[bandIndex]?.threshold === band.threshold
                        ? []
                        : [{ bandIndex, field: 'threshold' as const }]
                ),
                isTransient,
            });
        }}
        min={-60}
        max={0}
        unit="dB"
        defaultValue={-20}
    />
);

const ProofMacroImagerControl = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofMacroControlProps): ReactElement => (
    <KnobColumn
        label="Imager"
        sublabel="Width"
        value={patch.imgBandWidth.at(2) ?? 1}
        gestureOwner={gestureOwner}
        gestureAuthority={gestureAuthority}
        onChange={(value, isTransient) => {
            // Bands 2 and 3 move together and keep their spread; the
            // low bands stay where the preset put them, mono bass
            // included.
            const linked = getLinkedBandValues({
                values: [patch.imgBandWidth[2], patch.imgBandWidth[3]],
                representativeIndex: 0,
                requestedValue: value,
                min: PROOF_PATCH_RANGES.imgBandWidth[0],
                max: PROOF_PATCH_RANGES.imgBandWidth[1],
            });
            const widths: [number, number, number, number] = [...patch.imgBandWidth];
            widths[2] = linked[0] ?? widths[2];
            widths[3] = linked[1] ?? widths[3];
            onPatchChange({
                key: 'imgBandWidth',
                value: widths,
                changedParams: [2, 3].flatMap((bandIndex) =>
                    patch.imgBandWidth[bandIndex] === widths[bandIndex] ? [] : [{ bandIndex }]
                ),
                isTransient,
            });
        }}
        min={0}
        max={2}
        unit=""
        defaultValue={1}
    />
);

const ProofMacroExciterControl = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofMacroControlProps): ReactElement => (
    <KnobColumn
        label="Exciter"
        sublabel="Drive"
        value={patch.excBands[1]?.drive ?? 0.2}
        gestureOwner={gestureOwner}
        gestureAuthority={gestureAuthority}
        onChange={(value, isTransient) => {
            const drives = getLinkedBandValues({
                values: patch.excBands.map((band) => band.drive),
                representativeIndex: 1,
                requestedValue: value,
                min: PROOF_PATCH_RANGES.excBand.drive[0],
                max: PROOF_PATCH_RANGES.excBand.drive[1],
            });
            // A band switched off is a voicing decision — presets
            // ship exciters with a band deliberately out — so the
            // macro leaves the switches alone. With every band off
            // there is no voicing to protect and nothing to hear, so
            // driving up brings the whole module in.
            const anyBandEnabled = patch.excBands.some((band) => band.enabled);
            const bands = patch.excBands.map((band, bandIndex) => {
                const drive = drives[bandIndex] ?? band.drive;
                return {
                    ...band,
                    drive,
                    enabled: anyBandEnabled ? band.enabled : drive > 0.01,
                };
            });
            onPatchChange({
                key: 'excBands',
                value: bands,
                changedParams: bands.flatMap((band, bandIndex) => {
                    const previousBand = patch.excBands[bandIndex];
                    const changedParams: Array<{
                        bandIndex: number;
                        field: 'drive' | 'enabled';
                    }> = [];
                    if (previousBand?.drive !== band.drive) {
                        changedParams.push({ bandIndex, field: 'drive' as const });
                    }
                    if (previousBand?.enabled !== band.enabled) {
                        changedParams.push({ bandIndex, field: 'enabled' as const });
                    }
                    return changedParams;
                }),
                isTransient,
            });
        }}
        min={0}
        max={1}
        unit=""
        defaultValue={0}
    />
);

const ProofMacroControl = ({
    moduleIdx,
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofMacroControlProps & { moduleIdx: number }): ReactElement | null => {
    if (moduleIdx === 1) {
        return (
            <ProofMacroDynamicsControl
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    if (moduleIdx === 2) {
        return (
            <ProofMacroImagerControl
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    if (moduleIdx === 3) {
        return (
            <ProofMacroExciterControl
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    return null;
};

const ProofMacroStage = ({
    slot,
    deviceId,
    bypassed,
    bypassKey,
    color,
    label,
    control,
    onPatchChange,
}: {
    slot: number;
    deviceId: string;
    bypassed: boolean;
    bypassKey: ProofBypassKey;
    color: string;
    label: string;
    control: ReactElement;
    onPatchChange: ProofPatchChange;
}): ReactElement => (
    <div
        role="group"
        aria-label={`${label} stage`}
        className="min-w-0 rounded border border-border/50 bg-surface-inset p-2"
    >
        <div className="flex flex-col items-stretch gap-2">
            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label={`${label} module`}
                aria-pressed={!bypassed}
                className="min-h-9 min-w-0 whitespace-normal rounded border border-current/30 px-2 text-xs font-bold"
                style={{ color }}
                onClick={() => onPatchChange({ key: bypassKey, value: !bypassed })}
            >
                {label} {bypassed ? 'Off' : 'On'}
            </Button>
            <ProofTapMeter deviceId={deviceId} tapIndex={slot + 1} meterName={`After ${label}`} />
        </div>
        {control}
    </div>
);

const ProofMacroStages = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofMacroStagesProps): ReactElement => {
    const bypasses = [patch.eqBypassed, patch.dynBypassed, patch.imgBypassed, patch.excBypassed, patch.limBypassed];

    return (
        <div className="grid min-w-0 grid-cols-2 gap-2 @lg:grid-cols-3 @3xl:grid-cols-5">
            {patch.chainOrder.map((moduleIdx, slot) => {
                const bypassed = bypasses[moduleIdx] ?? false;
                const color = MODULE_COLORS[moduleIdx] ?? 'var(--color-accent-cyan)';
                const label = MODULE_LABELS[moduleIdx] ?? '?';
                const bypassKey = PROOF_BYPASS_KEYS[moduleIdx];
                if (bypassKey === undefined) {
                    throw new Error(`Invalid Proof module index: ${moduleIdx}`);
                }
                return (
                    <ProofMacroStage
                        key={moduleIdx}
                        slot={slot}
                        deviceId={deviceId}
                        bypassed={bypassed}
                        bypassKey={bypassKey}
                        color={color}
                        label={label}
                        onPatchChange={onPatchChange}
                        control={
                            <ProofMacroControl
                                moduleIdx={moduleIdx}
                                patch={patch}
                                gestureOwner={gestureOwner}
                                gestureAuthority={gestureAuthority}
                                onPatchChange={onPatchChange}
                            />
                        }
                    />
                );
            })}
        </div>
    );
};

export const ProofMacros = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofMacroStagesProps): ReactElement => (
    <Stack grow gap={2} className="px-3 py-2">
        <div className="grid w-full min-w-0 gap-2 @3xl:grid-cols-[minmax(9rem,1fr)_minmax(0,5fr)]">
            <Row align="start" className="w-full min-w-0 justify-start">
                <ProofTapMeter deviceId={deviceId} tapIndex={0} label="In" />
            </Row>
            <ProofMacroStages
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        </div>
    </Stack>
);

const KnobColumn = ({
    label,
    sublabel,
    value,
    onChange,
    gestureOwner,
    gestureAuthority,
    min,
    max,
    unit,
    defaultValue,
}: {
    label: string;
    sublabel: string;
    value: number;
    onChange: (value: number, isTransient?: boolean) => void;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    min: number;
    max: number;
    unit: string;
    defaultValue: number;
}): ReactElement => (
    <div className="flex flex-col items-center gap-1">
        <RotaryKnob
            value={value}
            aria-label={`${label} ${sublabel}`}
            onChange={onChange}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            min={min}
            max={max}
            step={0.1}
            defaultValue={defaultValue}
            size="md"
            tone="cyan"
        />
        <span className="text-xs text-foreground">{sublabel}</span>
        <span className="text-xs text-foreground font-mono">
            {value.toFixed(1)}
            {unit ? ` ${unit}` : ''}
        </span>
    </div>
);
