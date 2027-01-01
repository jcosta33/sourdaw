import { useEffect } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore } from '#/modules/Arrangement/stores';

import { proofDisclosureLevelFromState } from '../../models/ProofDisclosure';
import { type ProofPatch } from '../../models/ProofPatch';
import { DEFAULT_PROOF_STATE, proofStore } from '../../stores/proofStore';
import { hydrateProofDisclosureFromProject } from '../../useCases/hydrateProofDisclosureFromProject';
import {
    proofLimiterCeilingProjection,
    proofLimiterLookaheadProjection,
} from '../../useCases/proofParamBridge/reconcileProofLimiterCeiling';
import { proofPatchProjection } from '../../useCases/proofParamBridge/reconcileProofPatch';
import { rehydrateRestoredPatch } from '../../useCases/proofParamBridge/rehydrateRestoredPatch';

export function useProofPanelPatch(deviceId: string): ProofPatch {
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
            proofLimiterLookaheadProjection.ensure(deviceId);
            proofPatchProjection.ensure(deviceId);
        }
        if (projectLevel !== null && projectLevel !== uiLevel) {
            hydrateProofDisclosureFromProject(deviceId);
        }
    }, [deviceId, projectLevel, uiLevel, projectPatchHydrated]);

    return patch;
}
