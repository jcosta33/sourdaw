import { type AudioGraphApplyResult, type AudioGraphParameterTarget } from '../../models/AudioGraphBackend';

import { liveAutomationTargetKey as targetKey } from './liveAutomationTargetKey';
import {
    type LiveAutomationQueuedStamp,
    type LiveAutomationWriterPass,
    type LiveAutomationWriterTarget,
} from './nativeLiveAutomationWriterState';
import { recordNativeChains } from './recordNativeChains';

type CommittedAdmission = Readonly<{
    slot: LiveAutomationWriterTarget;
    queued: readonly LiveAutomationQueuedStamp[];
    cursorAdvance: number;
    newStamps: readonly LiveAutomationQueuedStamp[];
}>;

type CommittedRefresh = Readonly<{
    working: LiveAutomationWriterPass;
    projection: LiveAutomationWriterPass['inputs']['pending'];
    manualSends: readonly AudioGraphParameterTarget[];
}>;

function commitProjection(
    pass: LiveAutomationWriterPass,
    refresh: CommittedRefresh,
    admissions: readonly CommittedAdmission[]
): void {
    const { projection } = refresh;
    if (!projection) {
        return;
    }
    pass.targets = refresh.working.targets;
    pass.loopTargets = refresh.working.loopTargets;
    pass.inputs.reference = projection.reference;
    pass.inputs.strips = projection.strips;
    if (projection.vcas) {
        pass.inputs.vcas = projection.vcas;
    }
    // A removed send or a changed tap does not write to the installed edge.
    // Keep its last base in case project truth restores that edge mid-roll.
    pass.inputs.sendLevels = new Map([...pass.inputs.sendLevels, ...projection.sendLevels]);
    if (projection.sendSoloGates) {
        pass.inputs.sendSoloGates = projection.sendSoloGates;
    }
    const admitted = new Set(admissions.map(({ slot }) => targetKey(slot.target)));
    const owedSends = refresh.manualSends.filter((target) => !admitted.has(targetKey(target)));
    if (owedSends.length === 0) {
        pass.inputs.acceptedRevision = projection.revision;
    }
    // A saturated send queue can defer a replacement. Retry from the next
    // playhead observation, even if the window, pass or project changes.
    pass.inputs.inheritedHolds = owedSends;
    pass.inputs.inheritedStripControls = [];
    pass.inputs.inheritedVcaControls = [];
    pass.inputs.inheritedSendSoloGates = [];
    if (pass.inputs.pending?.revision === projection.revision) {
        pass.inputs.pending = null;
    }
}

export function commitNativeLiveAutomationResult({
    pass,
    refresh,
    admissions,
    result,
}: Readonly<{
    pass: LiveAutomationWriterPass;
    refresh: CommittedRefresh | null;
    admissions: readonly CommittedAdmission[];
    result?: Extract<AudioGraphApplyResult, { application: 'applied' }> | null;
}>): void {
    if (result) {
        // A pass writes parameters and edits no chain, but its reports are still
        // the engine's own account of the strips it touched — folding them in
        // keeps the chain record answering to the newest observation there is.
        recordNativeChains(result.reports);
        for (const { slot, cursorAdvance, queued, newStamps } of admissions) {
            slot.cursor += cursorAdvance;
            // Only newly charged stamps learn this fence. Device Hold and
            // immediate gates own no slot, and old survivors keep their fence:
            // `admitted_batch` is the number the engine gave this admission,
            // and the seam anchor waits for a snapshot that has drained it.
            for (const stamp of newStamps) {
                stamp.admittedBatch = result.admittedBatch ?? null;
            }
            slot.queued = [...queued];
        }
    }
    if (refresh) {
        commitProjection(pass, refresh, admissions);
    }
}
