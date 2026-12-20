export type HandbackRequest = {
    issue: number;
    pullRequest: number;
    claim: string;
    disposition: 'ready' | 'tracking' | 'needs-evidence';
};
export type HandbackClaimEvent = { id: string; kind: 'claim'; token: string; createdAt: string };
export type HandbackEvent =
    | HandbackClaimEvent
    | { id: string; kind: 'labeled' | 'unlabeled'; actor: string; label: string }
    | { id: string; kind: 'closed' | 'reopened'; actor: string };
export type HandbackBoard = { itemId: string; projectId: string; archived: boolean; status: string };
export type HandbackState = { open: boolean; statusLabels: string[]; events: HandbackEvent[]; boards: HandbackBoard[] };
export type HandbackProof = { receiptId: string; head: string; branch: string };
export type HandbackIntent = {
    request: HandbackRequest;
    initialState: HandbackState;
    claimId: string;
    proof: HandbackProof;
};
export type HandbackPort = {
    writerActor: string;
    withLease(callback: () => void): void;
    readState(): HandbackState;
    verifyDelivery(claim: HandbackClaimEvent): HandbackProof;
    assertNoSuccessor(proof: HandbackProof): void;
    readIntent(): HandbackIntent | null;
    writeIntent(intent: HandbackIntent): void;
    swapStatusLabels(destination: string): void;
    moveBoardStatus(board: HandbackBoard, destination: string): void;
    log(message: string): void;
};
export const HAND_BACK_STATUS = {
    ready: { label: 'status:ready', board: 'Ready' },
    tracking: { label: 'status:tracking', board: 'Tracking' },
    'needs-evidence': { label: 'status:needs-evidence', board: 'Needs evidence' },
} as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function stopHandback(reason: string): never {
    throw new Error(
        `Handback stopped: ${reason}. Inspect the partial state and replay only with the same intent after resolving the cause.`
    );
}

function validateInitial(state: HandbackState, request: HandbackRequest, operator: string): HandbackClaimEvent {
    if (!state.open || !same(state.statusLabels, ['status:active'])) {
        stopHandback('issue is closed or does not have exactly status:active');
    }
    if (state.boards.some((board) => board.archived || board.status !== 'In progress')) {
        stopHandback('a board is archived or is not In progress');
    }
    if (new Set(state.boards.map((board) => `${board.projectId}/${board.itemId}`)).size !== state.boards.length) {
        stopHandback('duplicate board membership');
    }
    return validateEpoch(state.events, request, operator);
}

function validateEpoch(events: HandbackEvent[], request: HandbackRequest, operator: string): HandbackClaimEvent {
    let boundary = -1;
    for (const [index, event] of events.entries()) {
        if (
            event.kind === 'closed' ||
            event.kind === 'reopened' ||
            (event.kind === 'unlabeled' && event.label === 'status:active')
        ) {
            boundary = index;
        }
    }
    const epoch = events.slice(boundary + 1);
    const activeAdds = epoch.filter((event) => event.kind === 'labeled' && event.label === 'status:active');
    const activeAdd = activeAdds[0];
    if (activeAdds.length !== 1 || !activeAdd || activeAdd.kind !== 'labeled' || activeAdd.actor !== operator) {
        stopHandback('current epoch does not contain the sole matching claim after active addition');
    }
    const activeIndex = epoch.indexOf(activeAdd);
    const claims = epoch.filter((event): event is HandbackClaimEvent => event.kind === 'claim');
    const claim = claims[0];
    if (
        claims.length !== 1 ||
        !claim ||
        claim.token !== request.claim ||
        epoch.indexOf(claim) <= activeIndex ||
        !claim.id ||
        !claim.createdAt
    ) {
        stopHandback('current epoch does not contain the sole matching claim after active addition');
    }
    return claim;
}

function validateState(state: HandbackState, intent: HandbackIntent, actor: string): 'initial' | 'swapped' {
    const initial = intent.initialState;
    const target = HAND_BACK_STATUS[intent.request.disposition];
    if (!state.open) {
        stopHandback('issue closed');
    }
    if (state.boards.length !== initial.boards.length) {
        stopHandback('board membership changed');
    }
    for (const board of initial.boards) {
        const current = state.boards.find(
            (candidate) => candidate.itemId === board.itemId && candidate.projectId === board.projectId
        );
        if (!current || current.archived || (current.status !== 'In progress' && current.status !== target.board)) {
            stopHandback('board replaced, archived, Done, or in an unexpected status');
        }
    }
    if (same(state.events, initial.events) && same(state.statusLabels, ['status:active'])) {
        if (state.boards.some((board) => board.status !== 'In progress')) {
            stopHandback('board moved before label swap');
        }
        return 'initial';
    }
    if (
        !same(state.events.slice(0, initial.events.length), initial.events) ||
        state.events.length !== initial.events.length + 2 ||
        !same(state.statusLabels, [target.label])
    ) {
        stopHandback('timeline or labels changed unexpectedly');
    }
    const tail = state.events.slice(initial.events.length);
    const added = tail.filter(
        (event) => event.kind === 'labeled' && event.label === target.label && event.actor === actor
    );
    const removed = tail.filter(
        (event) => event.kind === 'unlabeled' && event.label === 'status:active' && event.actor === actor
    );
    if (added.length !== 1 || removed.length !== 1) {
        stopHandback('label transition is partial or has an unexpected actor');
    }
    return 'swapped';
}

function prepareIntent(request: HandbackRequest, port: HandbackPort): HandbackIntent {
    if (
        !Number.isSafeInteger(request.issue) ||
        request.issue <= 0 ||
        !Number.isSafeInteger(request.pullRequest) ||
        request.pullRequest <= 0 ||
        !request.claim ||
        !Object.hasOwn(HAND_BACK_STATUS, request.disposition) ||
        !port.writerActor
    ) {
        stopHandback('invalid request or writer identity');
    }
    let intent = port.readIntent();
    const replay = intent !== null;
    if (!intent) {
        const initialState = port.readState();
        const claim = validateInitial(initialState, request, port.writerActor);
        const proof = port.verifyDelivery(claim);
        if (!proof.receiptId || !proof.head || !proof.branch) {
            stopHandback('delivery proof missing');
        }
        port.assertNoSuccessor(proof);
        intent = structuredClone({ request, initialState, claimId: claim.id, proof });
        port.writeIntent(intent);
    }
    if (!same(intent.request, request)) {
        stopHandback('persisted intent belongs to a different request');
    }
    const claim = validateInitial(intent.initialState, request, port.writerActor);
    if (claim.id !== intent.claimId || (replay && !same(port.verifyDelivery(claim), intent.proof))) {
        stopHandback('delivery proof or original claim changed');
    }
    return intent;
}

type Inspection = { phase: 'initial' | 'swapped'; state: HandbackState };
function transitionLabels(request: HandbackRequest, port: HandbackPort, inspect: () => Inspection): void {
    if (inspect().phase === 'initial') {
        try {
            port.swapStatusLabels(HAND_BACK_STATUS[request.disposition].label);
        } catch (error) {
            stopHandback(`label write failed: ${String(error)}`);
        }
        if (inspect().phase !== 'swapped') {
            stopHandback('label swap did not settle');
        }
    }
}

function transitionBoards(
    request: HandbackRequest,
    port: HandbackPort,
    intent: HandbackIntent,
    inspect: () => Inspection
): void {
    for (const original of intent.initialState.boards) {
        const snapshot = inspect();
        if (snapshot.phase !== 'swapped') {
            stopHandback('label swap no longer present');
        }
        const current = snapshot.state.boards.find(
            (board) => board.itemId === original.itemId && board.projectId === original.projectId
        );
        if (!current) {
            stopHandback('board disappeared');
        }
        if (current.status === HAND_BACK_STATUS[request.disposition].board) {
            continue;
        }
        try {
            port.moveBoardStatus(current, HAND_BACK_STATUS[request.disposition].board);
        } catch (error) {
            stopHandback(`board write failed: ${String(error)}`);
        }
        const readback = inspect();
        if (readback.phase !== 'swapped') {
            stopHandback('board move changed issue state');
        }
        const moved = readback.state.boards.find(
            (board) => board.itemId === original.itemId && board.projectId === original.projectId
        );
        if (!moved || moved.status !== HAND_BACK_STATUS[request.disposition].board) {
            stopHandback('board move did not settle');
        }
    }
}

function reportReadback(request: HandbackRequest, port: HandbackPort, inspect: () => Inspection): void {
    const final = inspect();
    if (
        final.phase !== 'swapped' ||
        final.state.boards.some((board) => board.status !== HAND_BACK_STATUS[request.disposition].board)
    ) {
        stopHandback('not all boards reached the destination');
    }
    const descriptions = final.state.boards.map(
        (board) => `project ${board.projectId}, item ${board.itemId}: ${board.status}`
    );
    const cardDescriptions = descriptions.join('; ');
    const cards = descriptions.length === 0 ? 'no project cards' : cardDescriptions;
    port.log(`Issue #${request.issue} OPEN, ${final.state.statusLabels.join(', ')}; ${cards}`);
}

export function executeIssueHandback(request: HandbackRequest, port: HandbackPort): void {
    port.withLease(() => {
        const intent = prepareIntent(request, port);
        const inspect = () => {
            port.assertNoSuccessor(intent.proof);
            const state = port.readState();
            return { phase: validateState(state, intent, port.writerActor), state };
        };
        transitionLabels(request, port, inspect);
        transitionBoards(request, port, intent, inspect);
        reportReadback(request, port, inspect);
    });
}
