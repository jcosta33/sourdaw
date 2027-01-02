import { captureAutomergeStorageTransactionScope } from '#/infra/store/storage/createAutomergeStorage';
import { clearParkedNativeClapAuxReturn } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { readRecordingEngaged, transportStore } from '#/modules/Transport/stores';
import { createHandler } from '#/utils/createHandler';
import {
    type HandlerCommitValidation,
    type HandlerExecutionResult,
    type HandlerValidationContext,
} from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type ClapAuxReturn, type RoutingAppAction } from '../../events/routingAppActions';
import { clapAuxReturnKey } from '../../stores/clapAuxReturnKey';
import {
    clapAuxReturnStore,
    describeClapAuxReturnPairRefusal,
    getClapAuxReturns,
    hasClapAuxReturnDraftRow,
    isClapAuxReturn,
    readClapAuxReturn,
    readClapAuxReturnFromDocument,
    readClapAuxReturnRowIds,
} from '../../stores/clapAuxReturnStore';
import { readClapAuxReturnWitness } from '../../stores/clapAuxReturnWitnessStore';
import { describeClapAuxReturnEndpointRefusal } from '../../useCases/clapAuxReturn/describeClapAuxReturnEndpointRefusal';
import {
    liveClapAuxReturnRemovalAttempts,
    type LiveRemoval,
} from '../../useCases/clapAuxReturn/liveClapAuxReturnRemovalAttempts';

type ReturnAction = Extract<RoutingAppAction, { type: 'setClapAuxReturn' }>;
type ReturnPayload = ReturnAction['payload'];

function hasStableRoutes({ route, expectedRoute }: ReturnPayload): boolean {
    return (route === null || isClapAuxReturn(route)) && (expectedRoute === null || isClapAuxReturn(expectedRoute));
}

type RoutesByBusId = NonNullable<typeof clapAuxReturnStore.value>['routesByBusId'];

type PromotionWitness = {
    project: string;
    restoredKey: string;
    writtenKey: string;
    promoted: ClapAuxReturn;
    rowIds: readonly string[];
    liveWitness: ReturnType<typeof readClapAuxReturnWitness>;
};

type ReplayContext = Pick<HandlerValidationContext, 'replaysRecordedHistory'>;
type ReturnEdit =
    { routes: RoutesByBusId; promotion?: PromotionWitness; reason?: never } | { reason: string; routes?: never };

const promotionByInverse = new WeakMap<ReturnAction, PromotionWitness>();

function omitBus(routes: RoutesByBusId, busId: string): RoutesByBusId {
    return Object.fromEntries(Object.entries(routes).filter(([id]) => id !== busId));
}

function rawReturnKey(routes: RoutesByBusId, busId: string): string {
    return clapAuxReturnKey(Object.hasOwn(routes, busId) ? routes[busId] : undefined);
}

function readRowIds(route: ClapAuxReturn): string[] {
    const doc = getCrdtDoc('root');
    return doc ? readClapAuxReturnRowIds(doc, route) : [];
}

function capturePromotion(action: ReturnAction, routes: RoutesByBusId): PromotionWitness | undefined {
    const { route, expectedRoute } = action.payload;
    if (!expectedRoute || (route && route.busId !== expectedRoute.busId)) {
        return undefined;
    }
    const { busId } = expectedRoute;
    const restoredKey = rawReturnKey(routes, busId);
    if (restoredKey !== clapAuxReturnKey(expectedRoute)) {
        return undefined;
    }
    const edited = projectEdit(routes, action).routes;
    const writtenKey = clapAuxReturnKey(route);
    if (!edited || clapAuxReturnKey(readClapAuxReturn(busId, edited)) !== writtenKey) {
        return undefined;
    }
    const promoted = getClapAuxReturns(edited).find(
        (candidate) =>
            !readClapAuxReturn(candidate.busId, routes) &&
            clapAuxReturnKey(candidate) === clapAuxReturnKey({ ...expectedRoute, busId: candidate.busId })
    );
    if (!promoted) {
        return undefined;
    }
    const rowIds = readRowIds(promoted);
    if (rowIds.length === 0) {
        return undefined;
    }
    return {
        project: captureProjectRootIdentity(),
        restoredKey,
        writtenKey,
        promoted,
        rowIds,
        liveWitness: readClapAuxReturnWitness(promoted),
    };
}

function isPromotionCurrent(witness: PromotionWitness): boolean {
    return (
        captureProjectRootIdentity() === witness.project &&
        readClapAuxReturnWitness(witness.promoted) === witness.liveWitness &&
        valuesEqual(readRowIds(witness.promoted), witness.rowIds)
    );
}

function replayPromotion(
    action: ReturnAction,
    routes: RoutesByBusId,
    siblings: ClapAuxReturn[],
    context?: ReplayContext
): PromotionWitness | undefined {
    if (!context?.replaysRecordedHistory) {
        return undefined;
    }
    const witness = promotionByInverse.get(action);
    const { route, expectedRoute } = action.payload;
    if (!witness || !route) {
        return undefined;
    }
    if (
        clapAuxReturnKey(route) !== witness.restoredKey ||
        clapAuxReturnKey(expectedRoute) !== witness.writtenKey ||
        rawReturnKey(routes, route.busId) !== witness.writtenKey
    ) {
        return undefined;
    }
    const promotedKey = clapAuxReturnKey(witness.promoted);
    if (siblings.some((sibling) => clapAuxReturnKey(sibling) === promotedKey) && isPromotionCurrent(witness)) {
        return witness;
    }
    return undefined;
}

function guardPromotion(witness: PromotionWitness): HandlerCommitValidation {
    return {
        documentId: 'root',
        beforeCommit: () => (isPromotionCurrent(witness) ? null : 'The promoted CLAP auxiliary return changed.'),
        validateDocument: () => null,
        release: () => {},
    };
}

type ReturnWriteIntent = { busId: string; key: string };

/** What a setClapAuxReturn actually writes: one bus set, one removal, or a legacy cross-Bus replacement's two. */
function returnWriteIntents(action: ReturnAction): ReturnWriteIntent[] {
    const { route, expectedRoute } = action.payload;
    if (route === null) {
        return expectedRoute ? [{ busId: expectedRoute.busId, key: clapAuxReturnKey(null) }] : [];
    }
    const written = { busId: route.busId, key: clapAuxReturnKey(route) };
    if (expectedRoute === null || expectedRoute.busId === route.busId) {
        return [written];
    }
    // Old history recorded replacing the only return across Buses as one action.
    return [{ busId: expectedRoute.busId, key: clapAuxReturnKey(null) }, written];
}

function isIdempotentReturnAction(action: ReturnAction): boolean {
    return clapAuxReturnKey(action.payload.route) === clapAuxReturnKey(action.payload.expectedRoute);
}

function laterReturnEditWritesBus(context: HandlerValidationContext | undefined, busId: string): boolean {
    if (!context) {
        return false;
    }
    return context.actions.slice(context.actionIndex + 1).some((later) => {
        if (later.type !== 'setClapAuxReturn' || !hasStableRoutes(later.payload) || isIdempotentReturnAction(later)) {
            return false;
        }
        return returnWriteIntents(later).some((intent) => intent.busId === busId);
    });
}

function guardReturnWrite(
    action: ReturnAction,
    promotion: PromotionWitness | undefined,
    context: HandlerValidationContext | undefined
): HandlerCommitValidation {
    const promotionGuard = promotion ? guardPromotion(promotion) : null;
    // A later action of the same batch that actually writes this Bus owns its
    // final value; its own guard checks where that write landed. An idempotent
    // later action writes nothing and registers no guard, so it owns nothing.
    const guarded = returnWriteIntents(action).filter((intent) => !laterReturnEditWritesBus(context, intent.busId));
    return {
        documentId: 'root',
        beforeCommit: () => {
            const promotionReason = promotionGuard?.beforeCommit() ?? null;
            if (promotionReason) {
                return promotionReason;
            }
            for (const intent of guarded) {
                const actual = clapAuxReturnKey(readClapAuxReturn(intent.busId));
                if (actual !== intent.key) {
                    return 'The CLAP auxiliary return changed before commit.';
                }
            }
            return null;
        },
        validateDocument: (document) => {
            const promotionReason = promotionGuard?.validateDocument(document) ?? null;
            if (promotionReason) {
                return promotionReason;
            }
            for (const intent of guarded) {
                const writtenKey = clapAuxReturnKey(readClapAuxReturnFromDocument(document, intent.busId));
                if (writtenKey !== intent.key) {
                    return 'The CLAP auxiliary return edit did not reach the document.';
                }
            }
            return null;
        },
        release: () => {},
    };
}

function projectEdit(routes: RoutesByBusId, action: ReturnAction, context?: ReplayContext): ReturnEdit {
    const { route, expectedRoute } = action.payload;
    const busId = expectedRoute?.busId ?? route?.busId;
    if (busId === undefined) {
        return { routes };
    }
    const previous = readClapAuxReturn(busId, routes);
    // Old history recorded replacing the only return across Buses as one action.
    const replacesLegacySingleton = route !== null && route.busId !== busId;
    if (
        clapAuxReturnKey(previous) !== clapAuxReturnKey(expectedRoute) ||
        (replacesLegacySingleton && Object.keys(routes).length !== 1)
    ) {
        return { reason: 'The selected CLAP auxiliary return changed.' };
    }
    const next = omitBus(routes, busId);
    if (!route) {
        return { routes: next };
    }
    const siblings = getClapAuxReturns(next);
    const promotion = replayPromotion(action, routes, siblings, context);
    const retained = promotion ? siblings.filter((sibling) => sibling.busId !== promotion.promoted.busId) : siblings;
    const reason = describeClapAuxReturnPairRefusal(route, retained);
    if (reason) {
        return { reason };
    }
    return { routes: { ...next, [route.busId]: route }, promotion };
}

function routesBeforeAction(context?: HandlerValidationContext): RoutesByBusId {
    let routes = clapAuxReturnStore.value?.routesByBusId ?? {};
    for (const action of context?.actions.slice(0, context.actionIndex) ?? []) {
        if (action.type === 'setClapAuxReturn' && hasStableRoutes(action.payload)) {
            routes = projectEdit(routes, action, context).routes ?? routes;
        }
    }
    return routes;
}

async function removeLiveReturn(
    action: ReturnAction,
    route: ClapAuxReturn,
    attempt: LiveRemoval
): Promise<HandlerExecutionResult> {
    const scope = captureAutomergeStorageTransactionScope();
    const refused = (reason: string): HandlerExecutionResult => {
        attempt.refusal = reason;
        return { status: 'conflict', reason, blocked: true };
    };
    const beforeRemoval = attempt.projectRefusal();
    if (beforeRemoval) {
        return refused(beforeRemoval);
    }
    const disconnected = await attempt.remove(attempt.currentRoot, attempt.projectRefusal);
    if (disconnected.outcome === 'refused') {
        return refused(disconnected.reason);
    }
    const { receipt } = disconnected;
    attempt.receipt = receipt;
    const currentRefusal = () =>
        attempt.projectRefusal() ??
        (receipt.isCurrent() ? null : 'The live Bus input changed before it could be saved.');
    const edit = projectEdit(routesBeforeAction(), action);
    const reason = currentRefusal() ?? edit.reason;
    if (reason || !edit.routes) {
        receipt.unsaved();
        return refused(reason ?? 'The Bus input could not be saved.');
    }
    const routes = edit.routes;
    scope(() => clapAuxReturnStore.set({ routesByBusId: routes }));
    return {
        status: 'written',
        commitValidation: {
            documentId: 'root',
            beforeCommit: currentRefusal,
            beforeMutation: attempt.projectRefusal,
            validateDocument: (document) =>
                hasClapAuxReturnDraftRow(document, route.busId)
                    ? 'The CLAP return was not removed from the project.'
                    : null,
            release: () => {},
            afterPublication: receipt.saved,
        },
    };
}

function admitRollingRemoval(
    action: ReturnAction,
    attempt: LiveRemoval,
    context: HandlerValidationContext | undefined
): HandlerExecutionResult | Promise<HandlerExecutionResult> {
    const { route, expectedRoute } = action.payload;
    if (
        route ||
        !expectedRoute ||
        context?.actions.length !== 1 ||
        context.executionMode ||
        context.replaysRecordedHistory ||
        !transportStore.value?.isPlaying ||
        readRecordingEngaged()
    ) {
        const reason = 'Stop playback to change a CLAP auxiliary return.';
        attempt.refusal = reason;
        return { status: 'conflict', reason, blocked: true };
    }
    return removeLiveReturn(action, expectedRoute, attempt);
}

export const handleSetClapAuxReturn = createHandler<'setClapAuxReturn'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: (action, context) =>
        hasStableRoutes(action.payload) &&
        projectEdit(routesBeforeAction(context), action, context).routes !== undefined,
    prepareAbort: (action) => {
        const attempt = liveClapAuxReturnRemovalAttempts.get(action);
        return () => attempt?.receipt?.unsaved();
    },
    execute: (action, context) => {
        const { payload } = action;
        const rollingAttempt = liveClapAuxReturnRemovalAttempts.get(action);
        if (rollingAttempt) {
            liveClapAuxReturnRemovalAttempts.delete(action);
            return admitRollingRemoval(action, rollingAttempt, context);
        }
        if (transportStore.value?.isPlaying || readRecordingEngaged()) {
            return { status: 'conflict', reason: 'Stop playback to change a CLAP auxiliary return.', blocked: true };
        }
        const edit = projectEdit(routesBeforeAction(), action, context);
        if (!edit.routes) {
            return { status: 'conflict', reason: edit.reason };
        }
        const reason =
            payload.route && describeClapAuxReturnEndpointRefusal(payload.route, getClapAuxReturns(edit.routes));
        if (reason) {
            return { status: 'conflict', reason, blocked: true };
        }
        clapAuxReturnStore.set({ routesByBusId: edit.routes });
        const previous = payload.expectedRoute;
        const clearParked = () => (previous ? clearParkedNativeClapAuxReturn(previous) : undefined);
        return {
            status: 'written',
            commitValidation: guardReturnWrite(action, edit.promotion, context),
            postCommitEffect: { kind: 'runtime-graph', remediation: 'retry' },
            afterCommit: clearParked,
            afterAmbiguousCommit: clearParked,
        };
    },
    isNoop: (action) =>
        clapAuxReturnKey(action.payload.route) === clapAuxReturnKey(action.payload.expectedRoute) &&
        projectEdit(routesBeforeAction(), action).routes !== undefined,
    describe: (action, context) => {
        const inverseAction: ReturnAction = {
            type: 'setClapAuxReturn',
            payload: { route: action.payload.expectedRoute, expectedRoute: action.payload.route },
        };
        const promotion = capturePromotion(action, routesBeforeAction(context));
        if (promotion) {
            promotionByInverse.set(inverseAction, promotion);
        }
        const activeRoute = action.payload.route ?? action.payload.expectedRoute;
        const format = activeRoute && 'portName' in activeRoute ? 'VST3' : 'CLAP';
        return {
            label: action.payload.route ? `Set ${format} auxiliary return` : `Disconnect ${format} auxiliary return`,
            inverseAction,
            redoAction: action,
        };
    },
    validateSessionEntry: ({ action, inverseAction, redoAction }) => {
        if (
            action.type !== 'setClapAuxReturn' ||
            inverseAction?.type !== 'setClapAuxReturn' ||
            redoAction?.type !== 'setClapAuxReturn'
        ) {
            return false;
        }
        if (![action.payload, inverseAction.payload, redoAction.payload].every(hasStableRoutes)) {
            return false;
        }
        const from = clapAuxReturnKey(action.payload.expectedRoute);
        const to = clapAuxReturnKey(action.payload.route);
        return (
            clapAuxReturnKey(inverseAction.payload.expectedRoute) === to &&
            clapAuxReturnKey(inverseAction.payload.route) === from &&
            clapAuxReturnKey(redoAction.payload.expectedRoute) === from &&
            clapAuxReturnKey(redoAction.payload.route) === to
        );
    },
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    undoable: true,
});
