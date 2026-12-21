import { isValidClaimToken, type ClaimCommentVersion } from './claimTrackerIssue.ts';

import type { IssueNativeState, IssueNativeStatus, WorkflowStatusName } from './issueStatus.ts';

export type HandbackDisposition = 'ready' | 'tracking' | 'needs-evidence';
export type HandbackRequest = {
    issue: number;
    pullRequest: number;
    claim: string;
    disposition: HandbackDisposition;
};
export type HandbackClaim = {
    commentId: number;
    token: string;
    version: ClaimCommentVersion;
    released: boolean;
    createdAt: string;
};
export type HandbackState = { open: boolean; native: IssueNativeState; claims: HandbackClaim[] };
export type HandbackProof = { receiptId: string; head: string; branch: string };
export type HandbackIntent = {
    request: HandbackRequest;
    initialState: HandbackState;
    claimId: number;
    proof: HandbackProof;
};
export type HandbackCompletion = { request: HandbackRequest; claimId: number; proof: HandbackProof };
export type HandbackPort = {
    withLease(callback: () => void): void;
    readState(): HandbackState;
    verifyDelivery(claim: HandbackClaim): HandbackProof;
    assertNoSuccessor(proof: HandbackProof): void;
    readIntent(): HandbackIntent | null;
    writeIntent(intent: HandbackIntent): void;
    readCompletion(): HandbackCompletion | null;
    writeCompletion(completion: HandbackCompletion): void;
    plainLabelExists(label: string): boolean;
    releaseClaim(claim: HandbackClaim): void;
    setNativeStatus(state: IssueNativeState, destination: WorkflowStatusName): void;
    addPlainLabel(label: string): void;
    log(message: string): void;
};
export const HANDBACK_DESTINATIONS: Record<HandbackDisposition, { nativeStatus: WorkflowStatusName; label?: string }> =
    {
        ready: { nativeStatus: 'Todo' },
        tracking: { nativeStatus: 'Backlog', label: 'tracking' },
        'needs-evidence': { nativeStatus: 'Backlog', label: 'needs-evidence' },
    };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function stopHandback(reason: string): never {
    throw new Error(
        `Handback stopped: ${reason}. Inspect the partial state and replay only with the same intent after resolving the cause.`
    );
}

function isClaimedStatus(status: IssueNativeStatus): boolean {
    return status.kind === 'workflow' && (status.name === 'In progress' || status.name === 'In review');
}

function sortedLabels(labels: string[]): string[] {
    return [...new Set(labels)].sort();
}

function sameLabels(left: string[], right: string[]): boolean {
    return same(sortedLabels(left), sortedLabels(right));
}

function validateInitial(state: HandbackState, request: HandbackRequest): HandbackClaim {
    if (!state.open || state.native.state !== 'OPEN') {
        stopHandback('issue is closed');
    }
    if (!isClaimedStatus(state.native.status)) {
        stopHandback('native status is not In progress or In review');
    }
    const seen = new Set<number>();
    for (const claim of state.claims) {
        if (seen.has(claim.commentId)) {
            stopHandback('duplicate claim comment');
        }
        seen.add(claim.commentId);
    }
    const active = state.claims.filter((claim) => !claim.released);
    const claim = active[0];
    if (active.length !== 1 || !claim || claim.token !== request.claim) {
        stopHandback('current epoch does not contain exactly one active claim for this token');
    }
    return claim;
}

function releasedClaims(claims: HandbackClaim[], claimId: number): HandbackClaim[] {
    return claims.map((claim) => (claim.commentId === claimId ? { ...claim, released: true } : claim));
}

type Phase = 'initial' | 'released' | 'status' | 'final';

function validateState(state: HandbackState, intent: HandbackIntent, winning: HandbackClaim): Phase {
    if (!state.open || state.native.state !== 'OPEN') {
        stopHandback('issue closed');
    }
    if (state.native.issueId !== intent.initialState.native.issueId) {
        stopHandback('issue identity changed');
    }
    const initialClaims = intent.initialState.claims;
    const afterRelease = releasedClaims(initialClaims, winning.commentId);
    const claimsNotReleased = same(state.claims, initialClaims);
    const claimsReleased = same(state.claims, afterRelease) && state.claims.every((claim) => claim.released);
    if (!claimsNotReleased && !claimsReleased) {
        stopHandback('claim comments changed unexpectedly');
    }
    const initialLabels = intent.initialState.native.labels;
    const destination = HANDBACK_DESTINATIONS[intent.request.disposition];
    if (claimsNotReleased) {
        if (!isClaimedStatus(state.native.status)) {
            stopHandback('native status changed before the claim was released');
        }
        if (!sameLabels(state.native.labels, initialLabels)) {
            stopHandback('labels changed before the claim was released');
        }
        return 'initial';
    }
    if (isClaimedStatus(state.native.status)) {
        if (!sameLabels(state.native.labels, initialLabels)) {
            stopHandback('labels changed before the native status update');
        }
        return 'released';
    }
    if (state.native.status.kind !== 'workflow' || state.native.status.name !== destination.nativeStatus) {
        stopHandback('native status is not the handback destination');
    }
    const finalLabels = destination.label === undefined ? initialLabels : [...initialLabels, destination.label];
    if (sameLabels(state.native.labels, finalLabels)) {
        return 'final';
    }
    if (destination.label !== undefined && sameLabels(state.native.labels, initialLabels)) {
        return 'status';
    }
    return stopHandback('labels changed unexpectedly');
}

function validateRequest(request: HandbackRequest): void {
    if (
        !Number.isSafeInteger(request.issue) ||
        request.issue <= 0 ||
        !Number.isSafeInteger(request.pullRequest) ||
        request.pullRequest <= 0 ||
        !isValidClaimToken(request.claim) ||
        !Object.hasOwn(HANDBACK_DESTINATIONS, request.disposition)
    ) {
        stopHandback('invalid request');
    }
}

function requirePlainLabel(request: HandbackRequest, port: HandbackPort): void {
    const label = HANDBACK_DESTINATIONS[request.disposition].label;
    if (label !== undefined && !port.plainLabelExists(label)) {
        stopHandback(
            `plain label "${label}" does not exist in the repository; create that label, then replay the same handback`
        );
    }
}

function prepareIntent(request: HandbackRequest, port: HandbackPort): HandbackIntent {
    validateRequest(request);
    let intent = port.readIntent();
    const replay = intent !== null;
    if (!intent) {
        const initialState = port.readState();
        const claim = validateInitial(initialState, request);
        const proof = port.verifyDelivery(claim);
        if (!proof.receiptId || !proof.head || !proof.branch) {
            stopHandback('delivery proof missing');
        }
        port.assertNoSuccessor(proof);
        intent = structuredClone({ request, initialState, claimId: claim.commentId, proof });
        port.writeIntent(intent);
    }
    if (!same(intent.request, request)) {
        stopHandback('persisted intent belongs to a different request');
    }
    const claim = validateInitial(intent.initialState, request);
    if (claim.commentId !== intent.claimId || (replay && !same(port.verifyDelivery(claim), intent.proof))) {
        stopHandback('delivery proof or original claim changed');
    }
    return intent;
}

function report(request: HandbackRequest, winning: HandbackClaim, port: HandbackPort): void {
    const destination = HANDBACK_DESTINATIONS[request.disposition];
    const labelText = destination.label === undefined ? '' : `; ${destination.label} label present`;
    port.log(
        `Issue #${request.issue} OPEN, native status ${destination.nativeStatus}${labelText}; ` +
            `released claim comment ${winning.commentId}`
    );
}

export function executeIssueHandback(request: HandbackRequest, port: HandbackPort): void {
    port.withLease(() => {
        validateRequest(request);
        const completion = port.readCompletion();
        if (completion === null) {
            requirePlainLabel(request, port);
        }
        const intent = prepareIntent(request, port);
        const winning = validateInitial(intent.initialState, request);
        const inspect = () => {
            port.assertNoSuccessor(intent.proof);
            const state = port.readState();
            return { phase: validateState(state, intent, winning), state };
        };
        if (completion !== null) {
            if (
                !same(completion.request, request) ||
                completion.claimId !== intent.claimId ||
                !same(completion.proof, intent.proof)
            ) {
                stopHandback('persisted completion belongs to a different request');
            }
            const snapshot = inspect();
            if (snapshot.phase !== 'final') {
                stopHandback('completed handback state changed');
            }
            report(request, winning, port);
            return;
        }
        let snapshot = inspect();
        if (snapshot.phase === 'initial') {
            try {
                port.releaseClaim(winning);
            } catch (error) {
                stopHandback(`claim release write failed: ${String(error)}`);
            }
            snapshot = inspect();
            if (snapshot.phase !== 'released') {
                stopHandback('claim release did not settle');
            }
        }
        if (snapshot.phase === 'released') {
            const destination = HANDBACK_DESTINATIONS[request.disposition];
            try {
                port.setNativeStatus(snapshot.state.native, destination.nativeStatus);
            } catch (error) {
                stopHandback(`native status write failed: ${String(error)}`);
            }
            snapshot = inspect();
            if (snapshot.phase !== 'status' && snapshot.phase !== 'final') {
                stopHandback('native status did not settle');
            }
        }
        if (snapshot.phase === 'status') {
            const label = HANDBACK_DESTINATIONS[request.disposition].label;
            if (label === undefined) {
                stopHandback('no plain label is required for this destination');
            }
            try {
                port.addPlainLabel(label);
            } catch (error) {
                stopHandback(`plain label write failed: ${String(error)}`);
            }
            snapshot = inspect();
            if (snapshot.phase !== 'final') {
                stopHandback('plain label did not settle');
            }
        }
        try {
            port.writeCompletion(structuredClone({ request, claimId: intent.claimId, proof: intent.proof }));
        } catch (error) {
            stopHandback(`completion boundary write failed: ${String(error)}`);
        }
        report(request, winning, port);
    });
}
