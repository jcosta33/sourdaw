import { type ReactElement, useLayoutEffect, useReducer, useRef, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { Stack } from '#/components/layout';

import { getProofPatchSnapshot, TARGET_LABELS, type ProofPatch, type ProofTarget } from '../../models/ProofPatch';
import { getProofState } from '../../stores/proofStore';
import { prepareProofPatchSelection } from '../../useCases/prepareProofPatchSelection';
import { proofLimiterCeiling, proofLimiterLookahead } from '../../useCases/proofParamBridge/proofLimiterCeiling';
import { proofParamCommit } from '../../useCases/proofParamBridge/proofParamCommit';
import {
    proofLimiterCeilingProjection,
    proofLimiterLookaheadProjection,
} from '../../useCases/proofParamBridge/reconcileProofLimiterCeiling';
import { proofPatchProjection } from '../../useCases/proofParamBridge/reconcileProofPatch';
import { reorderChain } from '../../useCases/proofParamBridge/reorderChain';
import { resetIntegratedMeters } from '../../useCases/proofParamBridge/resetIntegratedMeters';
import { setProofParamWithPatch } from '../../useCases/proofParamBridge/setProofParamWithPatch';
import { PROOF_PRESETS } from '../../useCases/proofPresets';
import { useProofCeilingSettlement } from '../hooks/useProofCeilingSettlement';

import { formatLufs, ProofDeskMetrics, ProofQuickReadMeters } from './ProofComparisonMeters';
import { ProofAbCompareChip, ProofNormalizationAlert } from './ProofMeterLeaves';
import { MODULE_LABELS, TRAILING_SECTIONS, type ProofPatchChange, type ProofSection } from './proofPanelModel';
import { ProofSectionContent } from './ProofPanelSections';
import { useProofPanelPatch } from './useProofPanelPatch';

// ── Helpers ──────────────────────────────────────────────────────────────────

// Selectable delivery targets. `custom` is deliberately absent: it is the state
// a saved project can carry, not one the user picks here.
const TARGET_OPTIONS: { value: ProofTarget; label: string }[] = (
    ['streaming', 'cd', 'club', 'broadcast', 'podcast'] as const
).map((value) => ({ value, label: TARGET_LABELS[value] }));

function matchesOrReconciled(next: number, prev: number, reconciledAndUnheld: boolean): boolean {
    return Object.is(next, prev) || reconciledAndUnheld;
}

function hasOnlyTargetChanged(patch: ProofPatch, previousPatch: { patch: ProofPatch; snapshot: string }): boolean {
    if (patch.target === previousPatch.patch.target && patch.targetLufs === previousPatch.patch.targetLufs) {
        return false;
    }
    return (
        getProofPatchSnapshot({
            ...patch,
            name: previousPatch.patch.name,
            presetId: previousPatch.patch.presetId,
            target: previousPatch.patch.target,
            targetLufs: previousPatch.patch.targetLufs,
        }) === previousPatch.snapshot
    );
}

function shouldPreserveActivePreview(input: {
    hasPreview: boolean;
    reconciledPatch: boolean;
    reconciledCeiling: boolean;
    reconciledLookahead: boolean;
    ceilingHeld: boolean;
    lookaheadHeld: boolean;
    patch: ProofPatch;
    previousPatch: { patch: ProofPatch; snapshot: string };
}): boolean {
    if (!input.hasPreview) {
        return false;
    }
    const {
        patch,
        previousPatch,
        reconciledPatch,
        reconciledCeiling,
        reconciledLookahead,
        ceilingHeld,
        lookaheadHeld,
    } = input;
    if (hasOnlyTargetChanged(patch, previousPatch)) {
        return true;
    }
    const ceilingOk = matchesOrReconciled(
        patch.limCeiling,
        previousPatch.patch.limCeiling,
        reconciledCeiling && !ceilingHeld
    );
    const lookaheadOk = matchesOrReconciled(
        patch.limLookahead,
        previousPatch.patch.limLookahead,
        reconciledLookahead && !lookaheadHeld
    );
    const hasReconciledUpdate = [reconciledPatch, reconciledCeiling, reconciledLookahead].some(Boolean);
    const identityStable =
        patch.name === previousPatch.patch.name &&
        (patch.presetId === undefined || patch.presetId === previousPatch.patch.presetId);
    return hasReconciledUpdate && identityStable && ceilingOk && lookaheadOk;
}

// ── Component ────────────────────────────────────────────────────────────────

export const ProofPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const patch = useProofPanelPatch(deviceId);

    const patchSnapshot = getProofPatchSnapshot(patch);
    const [gestureOwner, setGestureOwner] = useReducer((_owner: number, nextOwner: number) => nextOwner, 0);
    const activeGestureTokenRef = useRef(0);
    const activeGestureFinalizerRef = useRef<(() => void) | null>(null);
    const limiterPreviewTokenRef = useRef<number | null>(null);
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
        proofLimiterLookahead.cancelHeld(deviceId);
        proofParamCommit.cancelHeld(deviceId);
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
            proofLimiterLookahead.cancelHeld(previousDeviceId);
            proofParamCommit.cancelHeld(previousDeviceId);
            limiterPreviewTokenRef.current = null;
            acceptedPatchSnapshotRef.current = null;
            activeGestureFinalizerRef.current = null;
            advanceGestureOwner();
            return;
        }
        const acceptedPatch = acceptedPatchSnapshotRef.current === patchSnapshot;
        acceptedPatchSnapshotRef.current = null;
        if (previousPatch.snapshot !== patchSnapshot) {
            const reconciledPatch = proofPatchProjection.consumeReconciledFlag(deviceId);
            const reconciledCeiling = proofLimiterCeilingProjection.consumeReconciledFlag(deviceId);
            const reconciledLookahead = proofLimiterLookaheadProjection.consumeReconciledFlag(deviceId);
            if (acceptedPatch) {
                return;
            }
            const hasPreview =
                limiterPreviewTokenRef.current === activeGestureTokenRef.current ||
                proofPatchProjection.hasHeldPreview(deviceId);
            // Target-only replays and unrelated parameter reconciliations leave active previews intact.
            if (
                shouldPreserveActivePreview({
                    hasPreview,
                    reconciledPatch,
                    reconciledCeiling,
                    reconciledLookahead,
                    ceilingHeld: proofLimiterCeiling.isHeld(deviceId),
                    lookaheadHeld: proofLimiterLookahead.isHeld(deviceId),
                    patch,
                    previousPatch,
                })
            ) {
                return;
            }
            if (!proofLimiterCeiling.settlement(deviceId)) {
                proofLimiterCeiling.discard(deviceId);
            }
            if (!proofLimiterLookahead.settlement(deviceId)) {
                proofLimiterLookahead.discard(deviceId);
            }
            if (!proofParamCommit.settlement(deviceId)) {
                proofParamCommit.discardHeld(deviceId);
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
                const requiresPreview = limiterPreviewTokenRef.current === token;
                limiterPreviewTokenRef.current = edit.isTransient === true ? token : null;
                proofLimiterCeiling.change(deviceId, edit.value, edit.isTransient === true, {
                    requiresPreview,
                    onCommitted: acceptPatch,
                });
            } else if (edit.key === 'limLookahead') {
                const requiresPreview = limiterPreviewTokenRef.current === token;
                limiterPreviewTokenRef.current = edit.isTransient === true ? token : null;
                proofLimiterLookahead.change(deviceId, edit.value, edit.isTransient === true, {
                    requiresPreview,
                    onCommitted: acceptPatch,
                });
            } else {
                setProofParamWithPatch({ deviceId, ...edit, onCommitted: acceptPatch });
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
                <div className="text-[8px] uppercase tracking-[0.26em] text-[var(--color-accent-mint)]/(--label-soft-share)">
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
                            With Proof enabled: A dry at chain input, input and output gain bypassed · B wet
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
                    onLookaheadCancel={invalidateGesture}
                    onChainReorder={handleChainReorder}
                />
            </Stack>
        </Stack>
    );
};
