import { type ReactElement, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { getDawTabId } from '#/components/daw/DawTabStrip';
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
import { IMAGER_DEFAULT_LOW_XOVER_HZ } from '../helpers/proofImagerMath';
import { useProofCeilingSettlement } from '../hooks/useProofCeilingSettlement';

import { ProofChainLoudness } from './ProofChainLoudness';
import { formatLufs, ProofDeskMetrics, ProofQuickReadMeters } from './ProofComparisonMeters';
import { ProofNormalizationAlert } from './ProofMeterLeaves';
import { ProofPanelHeader } from './ProofPanelHeader';
import { type ProofPatchChange, type ProofSection } from './proofPanelModel';
import { ProofSectionContent } from './ProofPanelSections';
import { ProofTabFooter } from './ProofTabFooter';
import { useProofPanelPatch } from './useProofPanelPatch';

// ── Helpers ──────────────────────────────────────────────────────────────────

// Selectable delivery targets. `custom` is deliberately absent: it is the state
// a saved project can carry, not one the user picks here.
const TARGET_OPTIONS: { value: ProofTarget; label: string }[] = (
    ['streaming', 'cd', 'club', 'broadcast', 'podcast'] as const
).map((value) => ({ value, label: TARGET_LABELS[value] }));

type ProofLegacyComparisonProps = {
    deviceId: string;
    patch: ProofPatch;
    gestureOwner: number;
    gestureAuthority: GestureAuthority;
    onPatchChange: ProofPatchChange;
};

const ProofLegacyTargetControls = ({
    patch,
    onSelectTarget,
}: {
    patch: ProofPatch;
    onSelectTarget: (target: ProofTarget) => void;
}): ReactElement => (
    <div className="flex min-w-0 flex-wrap items-end gap-2">
        <label className="flex min-w-0 flex-col gap-1 text-xs">
            Target
            <DawCompactSelect
                className="max-w-full"
                aria-label="Target"
                value={patch.target}
                onChange={(event) => {
                    const option = TARGET_OPTIONS.find(({ value }) => value === event.target.value);
                    if (option) {
                        onSelectTarget(option.value);
                    }
                }}
            >
                {patch.target === 'custom' ? (
                    <option value="custom" disabled>
                        Custom
                    </option>
                ) : null}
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
            disabled={patch.target === 'custom'}
            onClick={() => onSelectTarget(patch.target)}
        >
            Apply target
        </DawPluginChip>
    </div>
);

const ProofLegacyComparisonSection = ({
    deviceId,
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofLegacyComparisonProps): ReactElement => (
    <section aria-label="Listening comparison" className="proof-window min-w-0 space-y-1 p-2">
        <div className="flex flex-wrap items-center gap-2">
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
                    onChange={(value, isTransient) => onPatchChange({ key: 'limCeiling', value, isTransient })}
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
);

type ProofPanelBodyProps = {
    section: ProofSection;
    deviceId: string;
    patch: ProofPatch;
    tabsId: string;
    panelId: string;
    gestureOwner: number;
    gestureAuthority: GestureAuthority;
    onPatchChange: ProofPatchChange;
    onSelectTarget: (target: ProofTarget) => void;
    children: ReactElement;
};

const ProofPanelBody = ({
    section,
    deviceId,
    patch,
    tabsId,
    panelId,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onSelectTarget,
    children,
}: ProofPanelBodyProps): ReactElement => {
    if (section === 'Chain') {
        return (
            <div className="min-w-0 pb-4">
                <div className="device-window-content">
                    <ProofChainLoudness deviceId={deviceId} patch={patch} onSelectTarget={onSelectTarget} />
                </div>
                <div className="proof-hr" />
                <div id={panelId} role="tabpanel" aria-labelledby={getDawTabId(tabsId, section)}>
                    {children}
                </div>
            </div>
        );
    }

    if (section === 'EQ' || section === 'Dynamics' || section === 'Imager' || section === 'Exciter') {
        return (
            <div className="proof-tab-shell">
                <div
                    id={panelId}
                    role="tabpanel"
                    aria-labelledby={getDawTabId(tabsId, section)}
                    className="proof-tab-panel"
                >
                    {children}
                </div>
                <ProofTabFooter deviceId={deviceId} patch={patch} onSelectTarget={onSelectTarget} />
            </div>
        );
    }

    return (
        <div className="min-w-0">
            <Stack gap={3} className="device-window-content min-w-0 py-3">
                <ProofLegacyTargetControls patch={patch} onSelectTarget={onSelectTarget} />
                <ProofLegacyComparisonSection
                    deviceId={deviceId}
                    patch={patch}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
                <ProofNormalizationAlert deviceId={deviceId} patch={patch} />
                <div id={panelId} role="tabpanel" aria-labelledby={getDawTabId(tabsId, section)}>
                    {children}
                </div>
            </Stack>
        </div>
    );
};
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

function useTrackedMonoBassFreq(deviceId: string, patch: ProofPatch): number {
    const initialFreq = patch.imgAutoMonoBass ? patch.imgMonoBassFreq : IMAGER_DEFAULT_LOW_XOVER_HZ;
    const [lastActive, setLastActive] = useState<{ deviceId: string; freq: number }>({
        deviceId,
        freq: initialFreq,
    });

    if (lastActive.deviceId !== deviceId) {
        setLastActive({ deviceId, freq: initialFreq });
        return initialFreq;
    }
    if (patch.imgAutoMonoBass && lastActive.freq !== patch.imgMonoBassFreq) {
        setLastActive({ deviceId, freq: patch.imgMonoBassFreq });
        return patch.imgMonoBassFreq;
    }
    return lastActive.freq;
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

    const tabsId = useId();
    const panelId = useId();
    const lastActiveMonoBassFreq = useTrackedMonoBassFreq(deviceId, patch);
    const [selection, setSelection] = useState<{ deviceId: string; section: ProofSection }>({
        deviceId,
        section: 'Chain',
    });
    if (selection.deviceId !== deviceId) {
        setSelection({ deviceId, section: 'Chain' });
    }
    const section = selection.deviceId === deviceId ? selection.section : 'Chain';

    return (
        <Stack
            as="section"
            role="region"
            aria-label="Proof mastering panel"
            tabIndex={0}
            className="@container h-full min-h-0 overflow-y-auto [&>*]:shrink-0"
        >
            <ProofPanelHeader
                deviceId={deviceId}
                patch={patch}
                section={section}
                tabsId={tabsId}
                panelId={panelId}
                onSelectPreset={handlePresetSelection}
                onSelectSection={(nextSection) => setSelection({ deviceId, section: nextSection })}
                onPatchChange={handlePatchChange}
            />
            <ProofPanelBody
                section={section}
                deviceId={deviceId}
                patch={patch}
                tabsId={tabsId}
                panelId={panelId}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={handlePatchChange}
                onSelectTarget={handleTargetSelection}
            >
                <ProofSectionContent
                    section={section}
                    patch={patch}
                    deviceId={deviceId}
                    lastActiveMonoBassFreq={lastActiveMonoBassFreq}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={handlePatchChange}
                    onLookaheadCancel={invalidateGesture}
                    onChainReorder={handleChainReorder}
                />
            </ProofPanelBody>
        </Stack>
    );
};
