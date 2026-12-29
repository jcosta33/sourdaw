import { getAgentAuditionPair } from '#/modules/AudioRendering/useCases';
import { parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { dbToGain } from '#/utils/audioLevelLaw';
import { digest } from '#/utils/canonicalDigest';

import { getPendingActionConfirmation } from '../stores/pendingActionConfirmationStore';
import {
    hasAuditionLoudness,
    hasExactKeys,
    isProofRecord,
    readAuditionLoudness,
} from '../validators/auditionProofValues';

import { agentRunLifecycle } from './agentRunLifecycle';
import { approvedProjectRevision } from './approvedProjectRevision';
import { digestCommandBatchContent } from './digestCommandBatchContent';
import { getAgentApprovalView } from './getAgentApprovalView';
import { metricGoalStateCodec } from './metricGoalStateCodec';

type RetainedArtifact = NonNullable<ReturnType<typeof getAgentAuditionPair>>['baseline'];

function renderAddress(value: unknown, route: string): { render: Record<string, unknown>; address: string } | null {
    if (
        !isProofRecord(value) ||
        !hasExactKeys(value, ['route', 'artifact', 'sampleRate', 'frameCount', 'channelCount', 'durationSeconds']) ||
        value.route !== route ||
        !isProofRecord(value.artifact) ||
        !hasExactKeys(value.artifact, ['contentAddress']) ||
        typeof value.artifact.contentAddress !== 'string' ||
        value.artifact.contentAddress.length === 0
    ) {
        return null;
    }
    return { render: value, address: value.artifact.contentAddress };
}

/** The artifact describes the measured render; its buffer is that whole render or an excerpt inside it. */
function isKeptPartOfRender(artifact: RetainedArtifact): boolean {
    return (
        Number.isSafeInteger(artifact.firstFrame) &&
        artifact.firstFrame >= 0 &&
        artifact.buffer.length > 0 &&
        artifact.firstFrame + artifact.buffer.length <= artifact.frameCount
    );
}

function hasValidRenderDimensions(artifact: RetainedArtifact): boolean {
    return (
        Number.isFinite(artifact.sampleRate) &&
        artifact.sampleRate > 0 &&
        Number.isSafeInteger(artifact.frameCount) &&
        artifact.frameCount >= 1 &&
        Number.isSafeInteger(artifact.channelCount) &&
        artifact.channelCount >= 1 &&
        Number.isFinite(artifact.durationSeconds) &&
        artifact.durationSeconds > 0
    );
}

function hasExactGeometry(value: Record<string, unknown>, artifact: RetainedArtifact): boolean {
    return (
        value.sampleRate === artifact.sampleRate &&
        value.frameCount === artifact.frameCount &&
        value.channelCount === artifact.channelCount &&
        value.durationSeconds === artifact.durationSeconds &&
        artifact.sampleRate === artifact.buffer.sampleRate &&
        artifact.channelCount === artifact.buffer.numberOfChannels &&
        isKeptPartOfRender(artifact) &&
        hasValidRenderDimensions(artifact)
    );
}

function isCurrentSide(render: Record<string, unknown>, artifact: RetainedArtifact, revision: string): boolean {
    return artifact.sourceRevision === revision && hasExactGeometry(render, artifact);
}

/** Both sides of the pair the proof names, each still of this revision and of the measured geometry. */
function retainedPair(baselineRender: unknown, previewRender: unknown, route: string, revision: string) {
    const baseline = renderAddress(baselineRender, route);
    const preview = renderAddress(previewRender, route);
    if (baseline === null || preview === null) {
        return null;
    }
    const pair = getAgentAuditionPair({ baselineAddress: baseline.address, previewAddress: preview.address });
    if (
        pair === null ||
        !isCurrentSide(baseline.render, pair.baseline, revision) ||
        !isCurrentSide(preview.render, pair.preview, revision)
    ) {
        return null;
    }
    return pair;
}

function sameRender(value: unknown, route: string, contentAddress: string): boolean {
    return (
        isProofRecord(value) &&
        value.route === route &&
        isProofRecord(value.artifact) &&
        value.artifact.contentAddress === contentAddress
    );
}

/** How long the kept stretch is when it is not the whole measured render. */
function readExcerptSeconds(baseline: RetainedArtifact): number | null {
    if (baseline.firstFrame === 0 && baseline.buffer.length === baseline.frameCount) {
        return null;
    }
    return baseline.buffer.length / baseline.sampleRate;
}

/** The figures the gains match on: the measured range's when the pair is whole, else the excerpt's own. */
function readHeardLoudness(
    pair: { baseline: RetainedArtifact; preview: RetainedArtifact },
    measured: { baselineLufs: number; proposedLufs: number }
) {
    if (readExcerptSeconds(pair.baseline) === null) {
        return measured;
    }
    const baselineLufs = pair.baseline.excerptLoudness;
    const proposedLufs = pair.preview.excerptLoudness;
    if (typeof baselineLufs !== 'number' || typeof proposedLufs !== 'number') {
        return null;
    }
    return { baselineLufs, proposedLufs };
}

const unavailable = (reason: string) => ({ status: 'unavailable' as const, reason });

const NOTHING_TO_COMPARE = 'Nothing to compare here: this part is silent or too quiet, before or after the change.';
const TOO_SHORT = 'Nothing to compare here: this part is too short to match its loudness.';
const UNKNOWN_LOUDNESS = 'Nothing to compare here: loudness could not be measured for this part.';

type AuditionInput = { confirmationId: string; targetId: string; selectedIntentGroupIds?: readonly string[] };
type GoalState = NonNullable<ReturnType<typeof metricGoalStateCodec>>;
type Proof = GoalState['proofs'][number];
type Preview = Proof['preview'];
type Provenance = NonNullable<Preview['provenance']>;
type ProofContext = {
    confirmationId: string;
    runId: string;
    targetId: string;
    revision: string;
    hash: string;
    run: NonNullable<ReturnType<typeof agentRunLifecycle.get>>;
};

function bindingMatches(
    state: GoalState,
    envelope: Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'],
    context: { revision: string; hash: string; runId: string; confirmationRevision: string }
): boolean {
    const binding = state.binding;
    return (
        binding !== null &&
        binding.revision === context.revision &&
        envelope.baseRevision === context.revision &&
        context.confirmationRevision === context.revision &&
        binding.contentHash === context.hash &&
        binding.runId === context.runId &&
        envelope.runId === context.runId &&
        binding.batchId === envelope.batchId &&
        binding.projectId === envelope.projectId
    );
}

function hasExactIntentSelection(groups: readonly string[], selected: readonly string[]): boolean {
    return (
        new Set(selected).size === selected.length &&
        selected.length === groups.length &&
        selected.every((id) => groups.includes(id))
    );
}

function readCurrentProposal(input: AuditionInput) {
    const confirmation = getPendingActionConfirmation(input.confirmationId);
    if (confirmation === null || confirmation.status !== 'proposed' || confirmation.supersededBy !== null) {
        return unavailable('This proposal is no longer awaiting approval.');
    }
    const view = getAgentApprovalView({ confirmationId: input.confirmationId });
    if (view === null || view.freshness.status !== 'current') {
        return unavailable('Measure the exact current proposal before auditioning it.');
    }
    const groups = view.intentGroups.map((group) => group.id);
    const selected = input.selectedIntentGroupIds ?? groups;
    if (!hasExactIntentSelection(groups, selected)) {
        return unavailable('Re-preview the selected actions to obtain their exact measured audio.');
    }
    const batch = confirmation.approvalSnapshot.commandBatch;
    const state = metricGoalStateCodec(confirmation.approvalSnapshot.metricGoalState);
    const run = agentRunLifecycle.get(confirmation.runId);
    if (
        batch === undefined ||
        state === null ||
        run === null ||
        ['completed', 'failed', 'cancelled', 'partially-completed'].includes(run.phase)
    ) {
        return unavailable('The proposal has no current admitted measurement pair.');
    }
    const parsed = parseVersionedCommandBatchEnvelope(batch.serialized, batch.authority);
    if (parsed.status !== 'valid') {
        return unavailable('The proposed command batch is unavailable.');
    }
    // The card asks whether this proposal is current through the same proof, so a save leaves the pair
    // audible against the proposal's own revision; any other change hands back the live one, which
    // no binding carries.
    const revision = approvedProjectRevision.readValidationRevision(confirmation.projectRevision);
    const hash = digestCommandBatchContent(parsed.envelope);
    if (
        !bindingMatches(state, parsed.envelope, {
            revision,
            hash,
            runId: confirmation.runId,
            confirmationRevision: confirmation.projectRevision,
        })
    ) {
        return unavailable('The measured proposal belongs to another project, revision or batch.');
    }
    return {
        status: 'current' as const,
        state,
        context: {
            confirmationId: confirmation.id,
            runId: confirmation.runId,
            targetId: input.targetId,
            revision,
            hash,
            run,
        },
    };
}

function proofMatches(preview: Preview, provenance: Provenance, context: ProofContext): boolean {
    return (
        preview.revision === context.revision &&
        preview.batchContentHash === context.hash &&
        provenance.runId === context.runId &&
        provenance.callId.length > 0 &&
        preview.targets.length === provenance.targets.length &&
        new Set(preview.targets.map((target) => target.targetId)).size === preview.targets.length &&
        new Set(provenance.targets.map((target) => target.targetId)).size === provenance.targets.length
    );
}

function scopeMatches(preview: Preview, target: Preview['targets'][number], targetId: string): boolean {
    if (target.targetKind === 'master') {
        return (
            targetId === 'master' && ['master', 'project'].includes(preview.scope.kind) && preview.targets.length === 1
        );
    }
    const scope = preview.scope;
    return (
        scope.kind === (target.targetKind === 'track' ? 'tracks' : 'buses') &&
        'ids' in scope &&
        scope.ids.length === preview.targets.length &&
        preview.targets.every((entry) => scope.ids.includes(entry.targetId))
    );
}

function readProofTarget(proof: Proof, context: ProofContext) {
    const preview = proof.preview;
    const provenance = preview.provenance;
    if (provenance === undefined || !proofMatches(preview, provenance, context)) {
        return null;
    }
    const target = preview.targets.find((entry) => entry.targetId === context.targetId);
    const source = provenance.targets.find((entry) => entry.targetId === context.targetId);
    if (
        target === undefined ||
        source === undefined ||
        !isProofRecord(target.audition) ||
        !hasExactKeys(target.audition, [
            'baseline',
            'preview',
            'baselineIntegratedLoudness',
            'previewIntegratedLoudness',
        ]) ||
        !scopeMatches(preview, target, context.targetId)
    ) {
        return null;
    }
    return { target, source, provenance, audition: target.audition };
}

type Receipt = NonNullable<NonNullable<ProofContext['run']['plan']>['applicationToolReceipts']>[number];

function receiptOriginMatches(receipt: Receipt, provenance: Provenance): boolean {
    return (
        (provenance.origin !== 'planner' || (receipt.turn >= 1 && receipt.origin === undefined)) &&
        (provenance.origin !== 'approval-preview' ||
            (receipt.turn === 0 && receipt.origin === 'application-verification'))
    );
}

function readReceiptTarget(proof: Proof, provenance: Provenance, context: ProofContext) {
    const receipt = context.run.plan?.applicationToolReceipts?.find(
        (entry) => entry.callId === provenance.callId && digest(entry) === proof.receiptDigest
    );
    if (
        receipt === undefined ||
        receipt.status !== 'success' ||
        receipt.toolName !== 'analysis.measure' ||
        receipt.revision !== context.revision ||
        receipt.turn !== provenance.turn ||
        !receiptOriginMatches(receipt, provenance)
    ) {
        return null;
    }
    return readReceiptPayloadTarget(receipt.data, context.targetId, proof.preview.range);
}

function readReceiptPayloadTarget(data: unknown, targetId: string, range: Preview['range']) {
    if (
        !isProofRecord(data) ||
        data.kind !== 'analysis-measurement' ||
        data.subject !== 'preview' ||
        !Array.isArray(data.targets)
    ) {
        return null;
    }
    const targets: unknown[] = data.targets;
    const target = targets.find((entry) => isProofRecord(entry) && entry.targetId === targetId);
    if (!isProofRecord(target)) {
        return null;
    }
    const agrees =
        isProofRecord(data.range) &&
        data.range.startBeat === range.startBeat &&
        data.range.endBeat === range.endBeat &&
        data.range.sectionId === range.sectionId;
    return { target, range: agrees ? range : null };
}

function matchedPair(input: {
    baseline: RetainedArtifact;
    proposed: RetainedArtifact;
    baselineLufs: number;
    proposedLufs: number;
    context: ProofContext;
    receiptDigest: string;
}) {
    const { baseline, proposed, baselineLufs, proposedLufs, context } = input;
    const matchLufs = Math.min(baselineLufs, proposedLufs);
    const baselineGain = dbToGain(matchLufs - baselineLufs);
    const proposedGain = dbToGain(matchLufs - proposedLufs);
    if (
        !Number.isFinite(baselineGain) ||
        !Number.isFinite(proposedGain) ||
        baselineGain < 0 ||
        baselineGain > 1 ||
        proposedGain < 0 ||
        proposedGain > 1
    ) {
        return null;
    }
    return {
        status: 'available' as const,
        identity: digest({
            confirmationId: context.confirmationId,
            targetId: context.targetId,
            hash: context.hash,
            revision: context.revision,
            receipt: input.receiptDigest,
            baseline: baseline.contentAddress,
            proposed: proposed.contentAddress,
            baselineLufs,
            proposedLufs,
        }),
        revision: context.revision,
        targetId: context.targetId,
        baseline: { buffer: baseline.buffer, gain: baselineGain, lufs: baselineLufs },
        preview: { buffer: proposed.buffer, gain: proposedGain, lufs: proposedLufs },
        matchLufs,
        excerptSeconds: readExcerptSeconds(baseline),
    };
}

function resolveProof(proof: Proof, context: ProofContext) {
    const resolved = readProofTarget(proof, context);
    if (resolved === null) {
        return null;
    }
    const receiptTarget = readReceiptTarget(proof, resolved.provenance, context);
    if (receiptTarget === null) {
        return null;
    }
    const pair = resolveVerifiedProof(proof, context, resolved, receiptTarget.target);
    return pair?.status === 'available' ? { ...pair, range: receiptTarget.range } : pair;
}

function resolveVerifiedProof(
    proof: Proof,
    context: ProofContext,
    resolved: NonNullable<ReturnType<typeof readProofTarget>>,
    receiptTarget: Record<string, unknown>
) {
    const { target, source, audition } = resolved;
    const route = target.targetKind === 'master' ? 'mixdown' : 'isolated-subgraph';
    const pair = retainedPair(audition.baseline, audition.preview, route, context.revision);
    const baselineLufs = readAuditionLoudness(audition.baselineIntegratedLoudness);
    const proposedLufs = readAuditionLoudness(audition.previewIntegratedLoudness);
    if (
        pair === null ||
        baselineLufs === null ||
        proposedLufs === null ||
        !sameRender(source.baseline, route, pair.baseline.contentAddress) ||
        !sameRender(source.preview, route, pair.preview.contentAddress) ||
        !sameRender(receiptTarget.baselineRender, route, pair.baseline.contentAddress) ||
        !sameRender(receiptTarget.previewRender, route, pair.preview.contentAddress)
    ) {
        return null;
    }
    const heard = readHeardLoudness(pair, { baselineLufs, proposedLufs });
    if (heard === null) {
        const values = [pair.baseline.excerptLoudness, pair.preview.excerptLoudness];
        if (values.includes('too-short')) {
            return unavailable(TOO_SHORT);
        }
        if (values.includes('silent')) {
            return unavailable(NOTHING_TO_COMPARE);
        }
        return unavailable(UNKNOWN_LOUDNESS);
    }
    return matchedPair({
        baseline: pair.baseline,
        proposed: pair.preview,
        ...heard,
        context,
        receiptDigest: proof.receiptDigest,
    });
}

/** Why no proof resolved: the target was never loud enough to match, or no audio is kept for it. */
function describeUnplayableTarget(proofs: readonly Proof[], context: ProofContext): string {
    const matchable = proofs.some((proof) => {
        if (proof.preview.batchContentHash !== context.hash) {
            return false;
        }
        const audition = proof.preview.targets.find((target) => target.targetId === context.targetId)?.audition;
        return (
            isProofRecord(audition) &&
            hasAuditionLoudness({
                baselineIntegratedLoudness: audition.baselineIntegratedLoudness,
                previewIntegratedLoudness: audition.previewIntegratedLoudness,
            })
        );
    });
    if (matchable) {
        return 'No audio is kept for this comparison. You can still confirm, or ask for the change again to hear it.';
    }
    const relevant = proofs.filter((proof) => proof.preview.batchContentHash === context.hash);
    for (const proof of relevant) {
        const audition = proof.preview.targets.find((target) => target.targetId === context.targetId)?.audition;
        if (!isProofRecord(audition)) {
            continue;
        }
        const values = [audition.baselineIntegratedLoudness, audition.previewIntegratedLoudness];
        if (
            values.some(
                (value) => isProofRecord(value) && value.status === 'unavailable' && value.reason === 'too-short'
            )
        ) {
            return TOO_SHORT;
        }
        if (
            values.some(
                (value) =>
                    isProofRecord(value) &&
                    value.status === 'unavailable' &&
                    (value.reason === 'silent' || value.reason === 'below-gate')
            )
        ) {
            return NOTHING_TO_COMPARE;
        }
    }
    return UNKNOWN_LOUDNESS;
}

/** Resolve only canonical receipt-backed resources; caller figures and addresses are never inputs. */
export function resolveMeasuredPreviewAudition(input: AuditionInput) {
    const proposal = readCurrentProposal(input);
    if (proposal.status === 'unavailable') {
        return proposal;
    }
    let silentExcerpt: ReturnType<typeof unavailable> | null = null;
    for (const proof of [...proposal.state.proofs].reverse()) {
        const resolved = resolveProof(proof, proposal.context);
        if (resolved === null) {
            continue;
        }
        if (resolved.status === 'available') {
            return resolved;
        }
        silentExcerpt = resolved;
    }
    return silentExcerpt ?? unavailable(describeUnplayableTarget(proposal.state.proofs, proposal.context));
}
