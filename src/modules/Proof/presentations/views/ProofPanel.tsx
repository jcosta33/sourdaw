import { type ReactElement, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { type GestureAuthority } from '#/components/daw/RotaryKnob';
import { Stack } from '#/components/layout';

import { getProofPatchSnapshot, type ProofPatch, type ProofTarget } from '../../models/ProofPatch';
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
import { setProofParamWithPatch } from '../../useCases/proofParamBridge/setProofParamWithPatch';
import { IMAGER_DEFAULT_LOW_XOVER_HZ } from '../helpers/proofImagerMath';
import { useProofCeilingSettlement } from '../hooks/useProofCeilingSettlement';

import { ProofChainLoudness } from './ProofChainLoudness';
import { ProofPanelHeader } from './ProofPanelHeader';
import { type ProofPatchChange, type ProofSection } from './proofPanelModel';
import { ProofSectionContent } from './ProofPanelSections';
import { ProofTabFooter } from './ProofTabFooter';
import { useProofPanelPatch } from './useProofPanelPatch';

// ── Helpers ──────────────────────────────────────────────────────────────────

type ProofPanelBodyProps = {
    section: ProofSection;
    deviceId: string;
    patch: ProofPatch;
    tabsId: string;
    panelId: string;
    onSelectTarget: (target: ProofTarget) => void;
    children: ReactElement;
};

const ProofPanelBody = ({
    section,
    deviceId,
    patch,
    tabsId,
    panelId,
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
