import { type ReactElement, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore } from '#/modules/Arrangement/stores';
import { getAudioSampleRate } from '#/modules/AudioEngine/useCases';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';

import { getLinkedBandValues } from '../../models/LinkedBandValues';
import { proofDisclosureLevelFromState } from '../../models/ProofDisclosure';
import {
    getProofPatchSnapshot,
    PROOF_PATCH_RANGES,
    TARGET_LABELS,
    type ProofPatch,
    type ProofPatchEdit,
    type ProofTarget,
} from '../../models/ProofPatch';
import { getProofLoudnessAlert } from '../../stores/proofLoudnessAlert';
import { PROOF_LOUDNESS_HISTORY_LENGTH } from '../../stores/proofLoudnessHistory';
import { proofStore, setProofAbBypass, getProofState, DEFAULT_PROOF_STATE } from '../../stores/proofStore';
import { hydrateProofDisclosureFromProject } from '../../useCases/hydrateProofDisclosureFromProject';
import { prepareProofPatchSelection } from '../../useCases/prepareProofPatchSelection';
import { proofLimiterCeiling } from '../../useCases/proofParamBridge/proofLimiterCeiling';
import { proofLimiterCeilingProjection } from '../../useCases/proofParamBridge/reconcileProofLimiterCeiling';
import { rehydrateRestoredPatch } from '../../useCases/proofParamBridge/rehydrateRestoredPatch';
import { reorderChain } from '../../useCases/proofParamBridge/reorderChain';
import { resetIntegratedMeters } from '../../useCases/proofParamBridge/resetIntegratedMeters';
import { setProofAbCompare } from '../../useCases/proofParamBridge/setProofAbCompare';
import { setProofParamWithPatch } from '../../useCases/proofParamBridge/setProofParamWithPatch';
import { PROOF_PRESETS } from '../../useCases/proofPresets';
import { LoudnessHistory } from '../components/LoudnessHistory';
import { ProofDynSection } from '../components/ProofDynSection';
import { ProofEqSection } from '../components/ProofEqSection';
import { ProofExciterSection } from '../components/ProofExciterSection';
import { ProofImagerSection } from '../components/ProofImagerSection';
import { ProofLimiterSection } from '../components/ProofLimiterSection';
import { TonalBalance } from '../components/TonalBalance';
import { useProofAnalyser } from '../hooks/useProofAnalyser';
import { useProofCeilingSettlement } from '../hooks/useProofCeilingSettlement';
import { useProofLoudnessHistory } from '../hooks/useProofLoudnessHistory';
import { useProofMeter } from '../hooks/useProofMeter';

// ── Helpers ──────────────────────────────────────────────────────────────────

const MODULE_LABELS = ['EQ', 'Dynamics', 'Imager', 'Exciter', 'Limiter'] as const;
const MODULE_COLORS = [
    'var(--color-accent-cyan)',
    'var(--color-accent-peach)',
    'var(--color-accent-mint)',
    'var(--color-accent-lavender)',
    'var(--color-state-danger)',
] as const;

// Selectable delivery targets. `custom` is deliberately absent: it is the state
// a saved project can carry, not one the user picks here.
const TARGET_OPTIONS: { value: ProofTarget; label: string }[] = (
    ['streaming', 'cd', 'club', 'broadcast', 'podcast'] as const
).map((value) => ({ value, label: TARGET_LABELS[value] }));

type ProofPatchChange = (edit: ProofPatchEdit) => void;

function formatLufs(v: number): string {
    if (v <= -100) {
        return '-∞';
    }
    return `${v.toFixed(1)}`;
}

function formatDb(v: number): string {
    if (v <= -100) {
        return '-∞';
    }
    return `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
}

const TRAILING_SECTIONS = ['Signal Chain', 'Metering'] as const;
type ProofSection = 'Macros' | (typeof MODULE_LABELS)[number] | (typeof TRAILING_SECTIONS)[number];

// ── Meter leaves ─────────────────────────────────────────────────────────────
//
// Everything fed by the ~16 ms meter poll is read here rather than at the panel
// root, so a meter frame re-renders the readout that shows it and leaves the
// desk — knobs, sections, gesture ownership — untouched.

const areTapPeaksEqual = (a: { peakL: number; peakR: number }, b: { peakL: number; peakR: number }): boolean =>
    a.peakL === b.peakL && a.peakR === b.peakR;

const areDynGrEqual = (a: readonly number[], b: readonly number[]): boolean =>
    a.every((value, index) => value === b[index]);

const ProofDeskMetrics = ({ deviceId }: { deviceId: string }): ReactElement => {
    const inputLufs = useProofMeter(deviceId, (state) => state.inputLufs);
    const outputLufs = useProofMeter(deviceId, (state) => state.outputLufs);
    const truePeakDb = useProofMeter(deviceId, (state) => state.truePeakDb);
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);

    return (
        <div className="grid min-w-0 grid-cols-2 gap-2 @md:grid-cols-4">
            <DawPluginMetricTile
                compact
                className="min-w-0"
                labelClassName="text-xs tracking-normal"
                detailClassName="text-xs leading-tight"
                valueClassName="text-[13px]"
                label="In"
                value={`${formatLufs(inputLufs)} LUFS`}
                detail="400 ms · after input trim"
            />
            <DawPluginMetricTile
                compact
                className="min-w-0"
                labelClassName="text-xs tracking-normal"
                detailClassName="text-xs leading-tight"
                valueClassName="text-[13px]"
                label="Out"
                value={`${formatLufs(outputLufs)} LUFS`}
                detail="400 ms output"
            />
            <DawPluginMetricTile
                compact
                className="min-w-0"
                labelClassName="text-xs tracking-normal"
                detailClassName="text-xs leading-tight"
                valueClassName="text-[13px]"
                label="Integrated"
                value={`${formatLufs(integratedLufs)} LUFS`}
                detail="Since reset · held in A"
            />
            <DawPluginMetricTile
                compact
                className="min-w-0"
                labelClassName="text-xs tracking-normal"
                detailClassName="text-xs leading-tight"
                valueClassName="text-[13px]"
                label="Peak"
                value={`${formatDb(truePeakDb)} dBTP`}
                detail="Maximum true peak since reset"
            />
        </div>
    );
};

const ProofQuickReadMeters = ({ deviceId }: { deviceId: string }): ReactElement => {
    const lra = useProofMeter(deviceId, (state) => state.lra);
    const correlation = useProofMeter(deviceId, (state) => state.correlation);
    const shortTerm = useProofMeter(deviceId, (state) => state.outputStLufs);
    const limiterGrDb = useProofMeter(deviceId, (state) => state.limiterGrDb);

    const readoutClass =
        'flex-col items-start gap-1 rounded border border-border/50 bg-surface-inset px-2 py-1 @4xl:flex-row @4xl:items-center @4xl:justify-between';

    return (
        <>
            <DawReadoutRow
                className={readoutClass}
                labelClassName="text-xs"
                label="LRA · since reset"
                value={`${lra.toFixed(1)} LU`}
                valueClassName="whitespace-nowrap text-xs text-foreground"
            />
            <DawReadoutRow
                className={readoutClass}
                labelClassName="text-xs"
                valueClassName="whitespace-nowrap text-xs text-foreground"
                label="Short-term · 3 s"
                value={`${formatLufs(shortTerm)} LUFS`}
            />
            <DawReadoutRow
                className={readoutClass}
                labelClassName="text-xs"
                label="Correlation"
                value={correlation.toFixed(2)}
                valueClassName="whitespace-nowrap text-xs text-foreground"
            />
            <DawReadoutRow
                className={readoutClass}
                labelClassName="text-xs"
                label="Limiter GR"
                value={`${Math.abs(limiterGrDb).toFixed(1)} dB`}
                valueClassName="whitespace-nowrap text-xs text-foreground"
            />
        </>
    );
};

const ProofTapMeter = ({
    deviceId,
    tapIndex,
    label,
    meterName,
}: {
    deviceId: string;
    tapIndex: number;
    label?: string;
    meterName?: string;
}): ReactElement => {
    const peaks = useProofMeter(
        deviceId,
        (state) => state.tapPeaks[tapIndex] ?? { peakL: -100, peakR: -100 },
        areTapPeaksEqual
    );

    return <MiniMeter peakL={peaks.peakL} peakR={peaks.peakR} label={label} meterName={meterName} />;
};

const ProofAbCompareChip = ({ deviceId }: { deviceId: string }): ReactElement => {
    const abBypass = useProofMeter(deviceId, (state) => state.abBypass);

    return (
        <DawPluginChip
            active={abBypass}
            aria-label="A/B compare"
            aria-pressed={abBypass}
            tone="mint"
            size="sm"
            onClick={() => {
                const next = !abBypass;
                setProofAbCompare(deviceId, next);
                setProofAbBypass({ deviceId, abBypass: next });
            }}
        >
            {abBypass ? 'A / dry' : 'B / wet'}
        </DawPluginChip>
    );
};

// ── Component ────────────────────────────────────────────────────────────────

export const ProofPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    // Subscribe to patch/layout state instead of the whole instances record.
    // The record gets a new identity on every meter frame — ~62 a second per
    // open device — so subscribing to it here re-rendered the entire desk on
    // every frame of every device, and cancelled in-flight knob gestures'
    // memoization along the way. Patch, layout and restoration status change on
    // edits or loads, so meter frames do not re-render this tree.
    const patch = useStoreSelector(
        proofStore,
        (instances) => instances?.[deviceId]?.patch ?? DEFAULT_PROOF_STATE.patch
    );
    const uiLevel = useStoreSelector(
        proofStore,
        (instances) => instances?.[deviceId]?.uiLevel ?? DEFAULT_PROOF_STATE.uiLevel
    );
    const projectPatchHydrated = useStoreSelector(
        proofStore,
        (instances) => instances?.[deviceId]?.projectPatchHydrated ?? false
    );
    const projectLevel = useStoreSelector(trackStore, (project) => {
        const device = project?.tracks
            .flatMap((track) => track.devices)
            .find((candidate) => candidate.id === deviceId && candidate.type === 'proof');
        return device ? proofDisclosureLevelFromState(device.deviceState) : null;
    });
    useEffect(() => {
        if (projectLevel !== null) {
            if (!projectPatchHydrated) {
                rehydrateRestoredPatch(deviceId);
            }
            proofLimiterCeilingProjection.ensure(deviceId);
        }
        if (projectLevel !== null && projectLevel !== uiLevel) {
            hydrateProofDisclosureFromProject(deviceId);
        }
    }, [deviceId, projectLevel, uiLevel, projectPatchHydrated]);

    const patchSnapshot = getProofPatchSnapshot(patch);
    const [gestureOwner, setGestureOwner] = useReducer((_owner: number, nextOwner: number) => nextOwner, 0);
    const activeGestureTokenRef = useRef(0);
    const activeGestureFinalizerRef = useRef<(() => void) | null>(null);
    const ceilingPreviewTokenRef = useRef<number | null>(null);
    const gestureDeviceIdRef = useRef(deviceId);
    const previousPatchRef = useRef({ patch, snapshot: patchSnapshot });
    const acceptedPatchSnapshotRef = useRef<string | null>(null);

    const advanceGestureOwner = (): number => {
        const nextOwner = activeGestureTokenRef.current + 1;
        activeGestureTokenRef.current = nextOwner;
        setGestureOwner(nextOwner);
        return nextOwner;
    };

    const invalidateGesture = (): void => {
        proofLimiterCeiling.cancelHeld(deviceId);
        acceptedPatchSnapshotRef.current = null;
        activeGestureFinalizerRef.current = null;
        advanceGestureOwner();
    };

    const finalizeActiveGesture = (): void => {
        const finalizer = activeGestureFinalizerRef.current;
        // Finalizers commit through handlePatchChange, so release ownership before invoking one.
        activeGestureFinalizerRef.current = null;
        finalizer?.();
    };

    const acquireGesture = (finalize: () => void): number => {
        const previousFinalizer = activeGestureFinalizerRef.current;
        activeGestureFinalizerRef.current = null;
        if (previousFinalizer) {
            previousFinalizer();
            // Accept A's committed snapshot before advancing ownership to B.
            acceptedPatchSnapshotRef.current = getProofPatchSnapshot(getProofState(deviceId).patch);
        }
        const nextOwner = advanceGestureOwner();
        activeGestureFinalizerRef.current = finalize;
        return nextOwner;
    };

    const gestureAuthority: GestureAuthority = {
        acquire: acquireGesture,
        isCurrent: (token) => Object.is(activeGestureTokenRef.current, token),
    };

    const afterCeilingSettlement = useProofCeilingSettlement(deviceId);

    useLayoutEffect(() => {
        const previousDeviceId = gestureDeviceIdRef.current;
        gestureDeviceIdRef.current = deviceId;
        const previousPatch = previousPatchRef.current;
        previousPatchRef.current = { patch, snapshot: patchSnapshot };
        if (previousDeviceId !== deviceId) {
            proofLimiterCeiling.cancelHeld(previousDeviceId);
            ceilingPreviewTokenRef.current = null;
            acceptedPatchSnapshotRef.current = null;
            activeGestureFinalizerRef.current = null;
            advanceGestureOwner();
            return;
        }
        const acceptedPatch = acceptedPatchSnapshotRef.current === patchSnapshot;
        acceptedPatchSnapshotRef.current = null;
        if (previousPatch.snapshot !== patchSnapshot && !acceptedPatch) {
            // A target-only history replay leaves a held ceiling's processing state intact.
            if (
                ceilingPreviewTokenRef.current === activeGestureTokenRef.current &&
                getProofPatchSnapshot({
                    ...patch,
                    name: previousPatch.patch.name,
                    presetId: previousPatch.patch.presetId,
                    target: previousPatch.patch.target,
                    targetLufs: previousPatch.patch.targetLufs,
                }) === previousPatch.snapshot
            ) {
                return;
            }
            if (!proofLimiterCeiling.settlement(deviceId)) {
                proofLimiterCeiling.discard(deviceId);
            }
            activeGestureFinalizerRef.current = null;
            advanceGestureOwner();
        }
    }, [deviceId, patch, patchSnapshot]);

    const handlePatchChange: ProofPatchChange = (edit) => {
        const token = activeGestureTokenRef.current;
        if (edit.isTransient !== true) {
            finalizeActiveGesture();
        }
        afterCeilingSettlement(() => {
            if (edit.isTransient === true && token !== activeGestureTokenRef.current) {
                return;
            }
            const acceptPatch = () => {
                acceptedPatchSnapshotRef.current = getProofPatchSnapshot(getProofState(deviceId).patch);
            };
            if (edit.isTransient !== true) {
                acceptedPatchSnapshotRef.current = null;
            }
            if (edit.key === 'limCeiling') {
                const requiresPreview = ceilingPreviewTokenRef.current === token;
                ceilingPreviewTokenRef.current = edit.isTransient === true ? token : null;
                proofLimiterCeiling.change(deviceId, edit.value, edit.isTransient === true, {
                    requiresPreview,
                    onCommitted: acceptPatch,
                });
            } else {
                setProofParamWithPatch({ deviceId, ...edit });
            }
            if (edit.isTransient === true) {
                acceptPatch();
            }
        });
    };

    const handleTargetSelection = (target: ProofTarget): void => {
        finalizeActiveGesture();
        afterCeilingSettlement(prepareProofPatchSelection(deviceId, { kind: 'target', target }));
    };

    const handlePresetSelection = (presetId: string): void => {
        invalidateGesture();
        afterCeilingSettlement(prepareProofPatchSelection(deviceId, { kind: 'preset', presetId }));
    };

    // The order use case owns the engine reorder and its persisted record.
    const handleChainReorder = (order: ProofPatch['chainOrder']): void => {
        finalizeActiveGesture();
        afterCeilingSettlement(() => {
            reorderChain({ deviceId, order });
            acceptedPatchSnapshotRef.current = null;
        });
    };

    const [selection, setSelection] = useState<{ deviceId: string; section: ProofSection }>({
        deviceId,
        section: 'Macros',
    });
    if (selection.deviceId !== deviceId) {
        setSelection({ deviceId, section: 'Macros' });
    }
    const section = selection.deviceId === deviceId ? selection.section : 'Macros';
    const presetValue = PROOF_PRESETS.some((preset) => preset.id === patch.presetId) ? patch.presetId : '';

    const renderSectionChip = (name: ProofSection): ReactElement => (
        <DawPluginChip
            key={name}
            type="button"
            active={section === name}
            aria-pressed={section === name}
            className={section === name ? 'underline' : ''}
            tone="mint"
            size="sm"
            onClick={() => setSelection({ deviceId, section: name })}
        >
            {name}
        </DawPluginChip>
    );

    return (
        <Stack
            as="section"
            role="region"
            aria-label="Proof mastering panel"
            tabIndex={0}
            className="proof-faceplate @container h-full min-h-0 overflow-y-auto rounded-[26px] p-3 [&>*]:shrink-0"
        >
            <Stack gap={3} className="min-w-0">
                <div className="text-[8px] uppercase tracking-[0.26em] text-[var(--color-accent-mint)]/70">
                    Mastering desk
                </div>
                <div className="flex min-w-0 flex-wrap items-end gap-2">
                    <label className="flex min-w-0 flex-col gap-1 text-xs">
                        Preset
                        <DawCompactSelect
                            className="max-w-full"
                            aria-label="Preset"
                            value={presetValue}
                            onChange={(event) => handlePresetSelection(event.target.value)}
                        >
                            {!presetValue && (
                                <option value="">{patch.name === 'Init' ? 'Init' : `Custom · ${patch.name}`}</option>
                            )}
                            {PROOF_PRESETS.map((preset) => (
                                <option key={preset.id} value={preset.id}>
                                    {preset.name}
                                </option>
                            ))}
                        </DawCompactSelect>
                    </label>
                    <label className="flex min-w-0 flex-col gap-1 text-xs">
                        Target
                        <DawCompactSelect
                            className="max-w-full"
                            aria-label="Target"
                            value={patch.target}
                            onChange={(event) => {
                                const option = TARGET_OPTIONS.find(({ value }) => value === event.target.value);
                                if (option) {
                                    handleTargetSelection(option.value);
                                }
                            }}
                        >
                            {patch.target === 'custom' && (
                                <option value="custom" disabled>
                                    Custom
                                </option>
                            )}
                            {TARGET_OPTIONS.map((option) => (
                                <option key={option.value} value={option.value}>
                                    {option.label}
                                </option>
                            ))}
                        </DawCompactSelect>
                    </label>
                    <output aria-label="Target loudness" className="text-xs tabular-nums">
                        {formatLufs(patch.targetLufs)} LUFS
                    </output>
                    <DawPluginChip
                        type="button"
                        tone="mint"
                        size="sm"
                        disabled={!presetValue}
                        onClick={() => {
                            if (presetValue) {
                                handlePresetSelection(presetValue);
                            }
                        }}
                    >
                        Apply preset
                    </DawPluginChip>
                    <DawPluginChip
                        type="button"
                        tone="mint"
                        size="sm"
                        disabled={patch.target === 'custom'}
                        onClick={() => handleTargetSelection(patch.target)}
                    >
                        Apply target
                    </DawPluginChip>
                </div>
                <div role="group" aria-label="Proof editor sections" className="flex flex-wrap items-center gap-1">
                    {renderSectionChip('Macros')}
                    <div
                        role="group"
                        aria-label="Processing stages in signal order"
                        className="flex min-w-0 flex-wrap items-center gap-1"
                    >
                        <span className="text-xs text-muted-foreground">Signal order</span>
                        {patch.chainOrder.map((moduleId) => {
                            const name = MODULE_LABELS[moduleId];
                            if (name === undefined) {
                                throw new Error(`Invalid Proof module index: ${moduleId}`);
                            }
                            return renderSectionChip(name);
                        })}
                    </div>
                    {TRAILING_SECTIONS.map(renderSectionChip)}
                </div>
                <section aria-label="Listening comparison" className="proof-window min-w-0 space-y-1 p-2">
                    <div className="flex flex-wrap items-center gap-2">
                        <ProofAbCompareChip deviceId={deviceId} />
                        <span className="text-xs">
                            With Proof enabled: A dry after input trim, last gain match · B wet
                        </span>
                        <DawPluginChip
                            type="button"
                            tone="mint"
                            size="sm"
                            aria-label="Reset meters (Integrated, Peak and LRA)"
                            onClick={() => resetIntegratedMeters(deviceId)}
                        >
                            Reset meters
                        </DawPluginChip>
                        <div className="flex shrink-0 items-center gap-2 @md:ml-auto">
                            <RotaryKnob
                                value={patch.limCeiling}
                                aria-label="Master limiter ceiling"
                                onChange={(value, isTransient) =>
                                    handlePatchChange({ key: 'limCeiling', value, isTransient })
                                }
                                gestureOwner={gestureOwner}
                                gestureAuthority={gestureAuthority}
                                min={-12}
                                max={0}
                                step={0.1}
                                defaultValue={-1}
                                size="md"
                                tone="cyan"
                            />
                            <span className="text-xs">Ceiling {patch.limCeiling.toFixed(1)} dBTP</span>
                        </div>
                    </div>
                    <ProofDeskMetrics deviceId={deviceId} />
                    <p className="text-xs">
                        Reset clears Integrated, Peak and LRA. In A, Integrated, LRA and downstream stage readings hold.
                    </p>
                    <div className="grid min-w-0 grid-cols-2 gap-1 @xl:grid-cols-4">
                        <ProofQuickReadMeters deviceId={deviceId} />
                    </div>
                </section>
                <ProofNormalizationAlert deviceId={deviceId} patch={patch} />
                <ProofSectionContent
                    section={section}
                    patch={patch}
                    deviceId={deviceId}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={handlePatchChange}
                    onChainReorder={handleChainReorder}
                />
            </Stack>
        </Stack>
    );
};

type ProofSectionContentProps = {
    section: ProofSection;
    patch: ProofPatch;
    deviceId: string;
    gestureOwner: number;
    gestureAuthority: GestureAuthority;
    onPatchChange: ProofPatchChange;
    onChainReorder: (order: ProofPatch['chainOrder']) => void;
};

const ProofSectionContent = ({
    section,
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onChainReorder,
}: ProofSectionContentProps): ReactElement => (
    <section aria-label={`${section} controls`} className="proof-window min-w-0 p-3">
        {section === 'Macros' && (
            <ProofMacros
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        )}
        {section === 'EQ' && (
            <ProofEqSection
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        )}
        {section === 'Dynamics' && (
            <ProofDynSectionWithMeters
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        )}
        {section === 'Imager' && (
            <ProofImagerSectionWithMeters
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        )}
        {section === 'Exciter' && (
            <ProofExciterSection
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        )}
        {section === 'Limiter' && (
            <ProofLimiterSectionWithMeters
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        )}
        {section === 'Signal Chain' && (
            <ProofSignalChain
                patch={patch}
                deviceId={deviceId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
                onChainReorder={onChainReorder}
            />
        )}
        {section === 'Metering' && <ProofMetering patch={patch} deviceId={deviceId} />}
    </section>
);

// ── Macros ───────────────────────────────────────────────────────────

const ProofMacros = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: {
    patch: ProofPatch;
    deviceId: string;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
}): ReactElement => {
    const bypasses = [patch.eqBypassed, patch.dynBypassed, patch.imgBypassed, patch.excBypassed, patch.limBypassed];
    const bypassKeys = ['eqBypassed', 'dynBypassed', 'imgBypassed', 'excBypassed', 'limBypassed'] as const;

    const controls: Partial<Record<number, ReactElement>> = {
        1: (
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
        ),
        2: (
            <KnobColumn
                label="Imager"
                sublabel="Width"
                value={patch.imgBandWidth[2] ?? 1}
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
        ),
        3: (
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
        ),
    };

    return (
        <Stack grow gap={2} className="px-3 py-2">
            <div className="grid w-full max-w-[56rem] min-w-0 gap-2 @3xl:grid-cols-[auto_minmax(0,1fr)]">
                <Row align="start" className="justify-start">
                    <ProofTapMeter deviceId={deviceId} tapIndex={0} label="IN" />
                </Row>
                <div className="grid min-w-0 grid-cols-2 gap-2 @lg:grid-cols-3 @3xl:grid-cols-5">
                    {patch.chainOrder.map((moduleIdx, slot) => {
                        const bypassed = bypasses[moduleIdx] ?? false;
                        const color = MODULE_COLORS[moduleIdx] ?? 'var(--color-accent-cyan)';
                        const label = MODULE_LABELS[moduleIdx] ?? '?';
                        return (
                            <div
                                key={moduleIdx}
                                role="group"
                                aria-label={`${label} stage`}
                                className="min-w-0 rounded border border-border/50 bg-surface-inset p-2"
                            >
                                <div className="flex flex-col items-start gap-1 @3xl:flex-row @3xl:items-center @3xl:justify-between">
                                    <Button
                                        variant="bare"
                                        size="bare"
                                        type="button"
                                        aria-label={`${label} module`}
                                        aria-pressed={!bypassed}
                                        className="min-h-9 min-w-0 whitespace-normal rounded border border-current/30 px-2 text-xs font-bold"
                                        style={{ color }}
                                        onClick={() => onPatchChange({ key: bypassKeys[moduleIdx]!, value: !bypassed })}
                                    >
                                        {label} {bypassed ? 'Off' : 'On'}
                                    </Button>
                                    <ProofTapMeter
                                        deviceId={deviceId}
                                        tapIndex={slot + 1}
                                        meterName={`After ${label}`}
                                    />
                                </div>
                                {controls[moduleIdx]}
                            </div>
                        );
                    })}
                </div>
            </div>
        </Stack>
    );
};

type SectionWithMetersProps = {
    patch: ProofPatch;
    deviceId: string;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
};

const ProofDynSectionWithMeters = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps): ReactElement => {
    // Compared by value: the engine hands the store a fresh gain-reduction array
    // per frame, so identity alone would re-render the whole dynamics section
    // ~62 times a second while the numbers sit still.
    const dynGr = useProofMeter(deviceId, (state) => state.dynGr, areDynGrEqual);

    return (
        <ProofDynSection
            patch={patch}
            dynGr={dynGr}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};

const ProofImagerSectionWithMeters = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps): ReactElement => {
    const correlation = useProofMeter(deviceId, (state) => state.correlation);

    return (
        <ProofImagerSection
            patch={patch}
            correlation={correlation}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};

const ProofLimiterSectionWithMeters = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: SectionWithMetersProps): ReactElement => {
    const limiterGrDb = useProofMeter(deviceId, (state) => state.limiterGrDb);
    const truePeakDb = useProofMeter(deviceId, (state) => state.truePeakDb);

    return (
        <ProofLimiterSection
            patch={patch}
            limiterGrDb={limiterGrDb}
            truePeakDb={truePeakDb}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};

// ── Signal chain ───────────────────────────────────────────────────────────

const ProofSignalChain = ({
    patch,
    deviceId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onChainReorder,
}: {
    patch: ProofPatch;
    deviceId: string;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: ProofPatchChange;
    onChainReorder: (order: ProofPatch['chainOrder']) => void;
}): ReactElement => {
    const moveModule = (fromIdx: number, direction: -1 | 1) => {
        const toIdx = fromIdx + direction;
        if (toIdx < 0 || toIdx >= 5) {
            return;
        }
        const newOrder: [number, number, number, number, number] = [...patch.chainOrder];
        const temp = newOrder[fromIdx]!;
        newOrder[fromIdx] = newOrder[toIdx]!;
        newOrder[toIdx] = temp;
        onChainReorder(newOrder);
    };

    return (
        <Stack grow gap={4} className="px-4 py-3">
            {/* Chain reorder */}
            <div className="relative">
                <span
                    id={`${deviceId}-chain-order-label`}
                    className="text-[8px] font-bold text-muted-foreground uppercase tracking-wider mb-2 block"
                >
                    Signal Chain Order
                </span>
                <Row wrap gap={1} role="group" aria-labelledby={`${deviceId}-chain-order-label`}>
                    <span className="text-[7px] text-muted-foreground">IN</span>
                    <div className="w-4 h-px bg-border/30" />
                    {patch.chainOrder.map((moduleIdx, slot) => {
                        const moduleLabel = MODULE_LABELS[moduleIdx] ?? 'module';
                        return (
                            <Row gap={1} key={moduleIdx}>
                                <Stack
                                    align="center"
                                    gap={0.5}
                                    className="px-2 py-1.5 rounded bg-surface-base/80 border border-border/30"
                                >
                                    <span className="text-[9px] font-bold" style={{ color: MODULE_COLORS[moduleIdx] }}>
                                        {moduleLabel}
                                    </span>
                                    <Row align="stretch" gap={0.5}>
                                        <Button
                                            variant="bare"
                                            size="bare"
                                            type="button"
                                            className="text-[8px] text-muted-foreground hover:text-foreground cursor-pointer px-1"
                                            onClick={() => moveModule(slot, -1)}
                                            disabled={slot === 0}
                                            aria-label={`Move ${moduleLabel} earlier in the chain`}
                                        >
                                            ←
                                        </Button>
                                        <Button
                                            variant="bare"
                                            size="bare"
                                            type="button"
                                            className="text-[8px] text-muted-foreground hover:text-foreground cursor-pointer px-1"
                                            onClick={() => moveModule(slot, 1)}
                                            disabled={slot === 4}
                                            aria-label={`Move ${moduleLabel} later in the chain`}
                                        >
                                            →
                                        </Button>
                                    </Row>
                                </Stack>
                                {slot < 4 ? <div className="w-4 h-px bg-border/30" /> : null}
                            </Row>
                        );
                    })}
                    <div className="w-4 h-px bg-border/30" />
                    <span className="text-[7px] text-muted-foreground">OUT</span>
                </Row>
                <span className="sr-only" role="status" aria-live="polite">
                    {`Signal chain order: ${patch.chainOrder
                        .map((moduleIdx) => MODULE_LABELS[moduleIdx] ?? 'module')
                        .join(', ')}`}
                </span>
            </div>

            {/* Latency info */}
            <ProofLatencyReadout deviceId={deviceId} />

            {/* Input/Output gain */}
            <Row align="stretch" gap={8}>
                <Stack align="center" gap={1}>
                    <span className="text-[8px] text-muted-foreground">Input Gain</span>
                    <RotaryKnob
                        value={patch.inputGain}
                        aria-label="Input gain"
                        onChange={(value, isTransient) => onPatchChange({ key: 'inputGain', value, isTransient })}
                        gestureOwner={gestureOwner}
                        min={GAIN_TRIM_DB.min}
                        max={GAIN_TRIM_DB.max}
                        step={0.5}
                        defaultValue={0}
                        size="md"
                        tone="cyan"
                        gestureAuthority={gestureAuthority}
                    />
                    <span className="text-[7px] text-muted-foreground font-mono">
                        {patch.inputGain > 0 ? '+' : ''}
                        {patch.inputGain.toFixed(1)} dB
                    </span>
                </Stack>
                <Stack align="center" gap={1}>
                    <span className="text-[8px] text-muted-foreground">Output Gain</span>
                    <RotaryKnob
                        value={patch.outputGain}
                        aria-label="Output gain"
                        onChange={(value, isTransient) => onPatchChange({ key: 'outputGain', value, isTransient })}
                        gestureOwner={gestureOwner}
                        min={GAIN_TRIM_DB.min}
                        max={GAIN_TRIM_DB.max}
                        step={0.5}
                        defaultValue={0}
                        size="md"
                        tone="cyan"
                        gestureAuthority={gestureAuthority}
                    />
                    <span className="text-[7px] text-muted-foreground font-mono">
                        {patch.outputGain > 0 ? '+' : ''}
                        {patch.outputGain.toFixed(1)} dB
                    </span>
                </Stack>
            </Row>
        </Stack>
    );
};

const ProofLatencyReadout = ({ deviceId }: { deviceId: string }): ReactElement => {
    const latency = useProofMeter(deviceId, (state) => state.latency);

    return (
        <Row gap={4} className="text-[8px] text-muted-foreground">
            <span>
                Reported latency: <span className="text-foreground font-mono">{latency} samples</span>
                {latency > 0 ? ` (${((latency / getAudioSampleRate()) * 1000).toFixed(1)}ms)` : ''}
            </span>
        </Row>
    );
};

// ── Metering ─────────────────────────────────────────────────────────────

const ProofMetering = ({ patch, deviceId }: { patch: ProofPatch; deviceId: string }): ReactElement => {
    const targetLufs = patch.targetLufs;
    const { status, fftData, fftVersion, sampleRate, fftSize } = useProofAnalyser(deviceId);

    return (
        <div className="grid min-w-0 grid-cols-1 @3xl:grid-cols-[minmax(0,1fr)_10rem]">
            {/* Advanced metering dashboard */}
            <Stack gap={3} className="min-w-0 py-2">
                {/* Loudness history */}
                <div>
                    <span className="text-[8px] font-bold text-muted-foreground uppercase tracking-wider mb-1 block">
                        Loudness History
                    </span>
                    <ProofLoudnessHistory deviceId={deviceId} targetLufs={targetLufs} />
                </div>

                {/* Tonal balance vs Harman target */}
                <div>
                    <span className="text-[8px] font-bold text-muted-foreground uppercase tracking-wider mb-1 block">
                        Tonal Balance
                    </span>
                    <TonalBalance
                        status={status}
                        fftData={fftData}
                        fftVersion={fftVersion}
                        sampleRate={sampleRate}
                        fftSize={fftSize}
                        genre={patch.target === 'club' ? 'edm' : undefined}
                        width={400}
                        height={120}
                    />
                </div>

                {/* Full metering grid */}
                <ProofMeterGrid deviceId={deviceId} />

                {/* Platform normalization info */}

                {/* Reset integrated button */}
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="text-[8px] text-muted-foreground hover:text-foreground border border-border/30 px-2 py-1 rounded cursor-pointer"
                    onClick={() => resetIntegratedMeters(deviceId)}
                >
                    Reset Integrated, Peak &amp; LRA
                </Button>
            </Stack>
            {/* Input vs Output comparison */}
            <ProofGainComparison deviceId={deviceId} />
        </div>
    );
};

const ProofLoudnessHistory = ({ deviceId, targetLufs }: { deviceId: string; targetLufs: number }): ReactElement => {
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);
    const samples = useProofLoudnessHistory(deviceId);

    return (
        <LoudnessHistory
            samples={samples}
            capacity={PROOF_LOUDNESS_HISTORY_LENGTH}
            targetLufs={targetLufs}
            integratedLufs={integratedLufs}
            width={400}
            height={140}
        />
    );
};

const ProofMeterGrid = ({ deviceId }: { deviceId: string }): ReactElement => {
    const outputLufs = useProofMeter(deviceId, (state) => state.outputLufs);
    const outputStLufs = useProofMeter(deviceId, (state) => state.outputStLufs);
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);
    const truePeakDb = useProofMeter(deviceId, (state) => state.truePeakDb);
    const lra = useProofMeter(deviceId, (state) => state.lra);
    const correlation = useProofMeter(deviceId, (state) => state.correlation);

    return (
        <Grid cols={3} gap={3}>
            <MeterCard label="Momentary LUFS" value={formatLufs(outputLufs)} unit="LUFS" />
            <MeterCard label="Short-term LUFS" value={formatLufs(outputStLufs)} unit="LUFS" />
            <MeterCard label="Integrated LUFS" value={formatLufs(integratedLufs)} unit="LUFS" />
            <MeterCard label="True Peak" value={formatDb(truePeakDb)} unit="dBTP" alert={truePeakDb > -1} />
            <MeterCard label="LRA" value={lra.toFixed(1)} unit="LU" />
            <MeterCard label="Correlation" value={correlation.toFixed(2)} unit="" alert={correlation < 0.3} />
        </Grid>
    );
};

const ProofNormalizationAlert = ({ deviceId, patch }: { deviceId: string; patch: ProofPatch }): ReactElement | null => {
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);
    const alert = getProofLoudnessAlert({
        target: patch.target,
        targetLufs: patch.targetLufs,
        integratedLufs,
    });

    if (!alert) {
        return null;
    }

    return (
        <div
            role="alert"
            aria-live="polite"
            className="px-3 py-2 rounded bg-[var(--color-accent-peach)]/10 border border-[var(--color-accent-peach)]/20 text-[9px] text-[var(--color-accent-peach)]"
        >
            {`${alert.message} ${alert.advice}`}
        </div>
    );
};

const ProofGainComparison = ({ deviceId }: { deviceId: string }): ReactElement => {
    const inputLufs = useProofMeter(deviceId, (state) => state.inputLufs);
    const outputLufs = useProofMeter(deviceId, (state) => state.outputLufs);

    return (
        <Stack justify="center" gap={2} className="min-w-0 border-t border-border/20 p-2 @3xl:border-t-0 @3xl:border-l">
            <div className="text-center">
                <span className="text-[7px] text-muted-foreground uppercase tracking-wider block mb-1">Input</span>
                <span className="text-lg font-mono text-foreground">{formatLufs(inputLufs)}</span>
                <span className="text-[7px] text-muted-foreground block">LUFS</span>
            </div>
            <div className="w-full h-px bg-border/20" />
            <div className="text-center">
                <span className="text-[7px] text-muted-foreground uppercase tracking-wider block mb-1">Output</span>
                <span className="text-lg font-mono text-foreground">{formatLufs(outputLufs)}</span>
                <span className="text-[7px] text-muted-foreground block">LUFS</span>
            </div>
            <div className="w-full h-px bg-border/20" />
            <div className="text-center">
                <span className="text-[7px] text-muted-foreground uppercase tracking-wider block mb-1">
                    Gain Applied
                </span>
                <span className="text-sm font-mono text-foreground">
                    {outputLufs > -100 && inputLufs > -100
                        ? `${outputLufs - inputLufs > 0 ? '+' : ''}${(outputLufs - inputLufs).toFixed(1)}`
                        : '—'}
                </span>
                <span className="text-[7px] text-muted-foreground block">dB</span>
            </div>
        </Stack>
    );
};

const MeterCard = ({
    label,
    value,
    unit,
    alert,
}: {
    label: string;
    value: string;
    unit: string;
    alert?: boolean;
}): ReactElement => (
    <div
        className="daw-readout-well rounded px-2 py-1.5"
        style={{
            border: alert ? '1px solid rgba(239,68,68,0.3)' : '1px solid rgba(0,0,0,0.4)',
            borderBottom: alert ? '1px solid rgba(239,68,68,0.2)' : '1px solid rgba(40,40,40,0.3)',
        }}
        role={alert ? 'alert' : undefined}
        aria-live={alert ? 'polite' : undefined}
        aria-label={alert ? `${label} out of range: ${value} ${unit}`.trim() : undefined}
    >
        <span className="text-[7px] text-muted-foreground block">{label}</span>
        <span className={`text-sm font-mono ${alert ? 'text-[var(--color-state-danger)]' : 'text-foreground'}`}>
            {value}
        </span>
        {unit ? <span className="text-[7px] text-muted-foreground ml-1">{unit}</span> : null}
    </div>
);

// ── Shared sub-components ────────────────────────────────────────────────────

const MiniMeter = ({
    peakL,
    peakR,
    label,
    meterName,
}: {
    peakL: number;
    peakR: number;
    label?: string;
    meterName?: string;
}): ReactElement => {
    const height = 24;
    const normalize = (db: number) => Math.max(0, Math.min(1, (db + 60) / 60));
    const hL = normalize(peakL) * height;
    const hR = normalize(peakR) * height;
    const accessibleName = `${meterName ?? label ?? 'Tap'} peak`;
    const clampDb = (db: number) => Math.round(Math.max(-60, Math.min(0, db)));

    return (
        <Stack align="center" gap={0.5}>
            {label ? <span className="text-xs text-foreground">{label}</span> : null}
            <Row align="stretch" className="gap-px">
                <div
                    className="w-1 bg-surface-inset rounded-sm overflow-hidden"
                    style={{ height }}
                    role="meter"
                    aria-label={`${accessibleName} left`}
                    aria-valuemin={-60}
                    aria-valuemax={0}
                    aria-valuenow={clampDb(peakL)}
                    aria-valuetext={`${clampDb(peakL)} dB`}
                >
                    <div
                        className="w-full bg-[var(--color-accent-mint)] rounded-sm transition-all duration-75"
                        style={{ height: hL, marginTop: height - hL }}
                    />
                </div>
                <div
                    className="w-1 bg-surface-inset rounded-sm overflow-hidden"
                    style={{ height }}
                    role="meter"
                    aria-label={`${accessibleName} right`}
                    aria-valuemin={-60}
                    aria-valuemax={0}
                    aria-valuenow={clampDb(peakR)}
                    aria-valuetext={`${clampDb(peakR)} dB`}
                >
                    <div
                        className="w-full bg-[var(--color-accent-mint)] rounded-sm transition-all duration-75"
                        style={{ height: hR, marginTop: height - hR }}
                    />
                </div>
            </Row>
        </Stack>
    );
};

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
