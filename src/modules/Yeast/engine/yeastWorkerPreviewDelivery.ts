import {
    YEAST_PREVIEW_CAPACITY,
    type YeastPreviewBlock,
    type YeastPreviewPackedPage,
} from '../models/YeastPreviewSnapshot';

import { decodeYeastPreviewPage } from './yeastWorkerReplies';

const PREVIEW_DELIVERY_QUEUE_CAPACITY = 1;
const PREVIEW_ACCEPTANCE_CAPACITY = 16;
const PREVIEW_ROUTE_CAPACITY = YEAST_PREVIEW_CAPACITY;

export type YeastPreviewScope = {
    rackId: string;
    routeId: string;
    trackId: string;
};

type PreviewRouteState = {
    readonly scope: YeastPreviewScope;
    readonly captureEpoch: number;
    readonly acceptedRequestIds: Float64Array;
    readonly acceptedCaptureEpochs: Float64Array;
    acceptedWriteIndex: number;
    readonly queuePages: Array<YeastPreviewPackedPage | undefined>;
    readonly queueExtraDropped: Float64Array;
    readonly queueCaptureEpochs: Float64Array;
    queueReadIndex: number;
    queueSize: number;
    unreportedDrops: number;
    deliveryTimer: ReturnType<typeof setTimeout> | null;
};

export type YeastPreviewRouteHandle = PreviewRouteState;

type YeastPreviewPageReply = {
    readonly requestId: number;
    readonly captureEpoch: number;
    readonly page: YeastPreviewPackedPage;
};

type PreviewRouteTable = Map<string, Map<string, PreviewRouteState>>;

type PreviewDeliveryState = {
    readonly routes: PreviewRouteTable;
    routeCount: number;
    readonly onBlock: (preview: YeastPreviewBlock) => void;
};

export type YeastPreviewDelivery = {
    openRoute: (scope: YeastPreviewScope, captureEpoch: number) => YeastPreviewRouteHandle;
    removeRoute: (scope: YeastPreviewScope) => void;
    releaseRoute: (
        binding: Readonly<{
            rackId: string;
            routeId: string;
            trackId: string;
            captureEpoch: number;
        }>
    ) => void;
    rememberProcessedRequest: (handle: YeastPreviewRouteHandle, requestId: number, captureEpoch: number) => void;
    submitPage: (reply: YeastPreviewPageReply) => void;
    clear: () => void;
};

function createPreviewRoute(scope: YeastPreviewScope, captureEpoch: number): PreviewRouteState {
    const acceptedRequestIds = new Float64Array(PREVIEW_ACCEPTANCE_CAPACITY);
    acceptedRequestIds.fill(-1);
    const acceptedCaptureEpochs = new Float64Array(PREVIEW_ACCEPTANCE_CAPACITY);
    acceptedCaptureEpochs.fill(-1);
    return {
        scope,
        captureEpoch,
        acceptedRequestIds,
        acceptedCaptureEpochs,
        acceptedWriteIndex: 0,
        queuePages: Array.from({ length: PREVIEW_DELIVERY_QUEUE_CAPACITY }),
        queueExtraDropped: new Float64Array(PREVIEW_DELIVERY_QUEUE_CAPACITY),
        queueCaptureEpochs: new Float64Array(PREVIEW_DELIVERY_QUEUE_CAPACITY),
        queueReadIndex: 0,
        queueSize: 0,
        unreportedDrops: 0,
        deliveryTimer: null,
    };
}

function findPreviewRoute(routes: PreviewRouteTable, scope: YeastPreviewScope): PreviewRouteState | undefined {
    const route = routes.get(scope.rackId)?.get(scope.routeId);
    if (!route) {
        return undefined;
    }
    if (route.scope.trackId !== scope.trackId) {
        return undefined;
    }
    return route;
}

function rememberPreviewRequest(route: PreviewRouteState, requestId: number, captureEpoch: number): void {
    route.acceptedRequestIds[route.acceptedWriteIndex] = requestId;
    route.acceptedCaptureEpochs[route.acceptedWriteIndex] = captureEpoch;
    route.acceptedWriteIndex = (route.acceptedWriteIndex + 1) % PREVIEW_ACCEPTANCE_CAPACITY;
}

function consumePreviewRequest(route: PreviewRouteState, requestId: number, captureEpoch: number): boolean {
    for (let index = 0; index < route.acceptedRequestIds.length; index++) {
        if (route.acceptedRequestIds[index] === requestId && route.acceptedCaptureEpochs[index] === captureEpoch) {
            route.acceptedRequestIds[index] = -1;
            route.acceptedCaptureEpochs[index] = -1;
            return true;
        }
    }
    return false;
}

function accountPreviewDrops(route: PreviewRouteState, droppedEvents: number): void {
    if (droppedEvents <= 0) {
        return;
    }
    if (route.queueSize > 0) {
        const lastIndex = (route.queueReadIndex + route.queueSize - 1) % PREVIEW_DELIVERY_QUEUE_CAPACITY;
        const extraDropped = route.queueExtraDropped[lastIndex] ?? 0;
        route.queueExtraDropped[lastIndex] = Math.min(Number.MAX_SAFE_INTEGER, extraDropped + droppedEvents);
        return;
    }
    route.unreportedDrops = Math.min(Number.MAX_SAFE_INTEGER, route.unreportedDrops + droppedEvents);
}

function clearPreviewDelivery(route: PreviewRouteState): void {
    if (route.deliveryTimer !== null) {
        clearTimeout(route.deliveryTimer);
        route.deliveryTimer = null;
    }
    for (let index = 0; index < route.queuePages.length; index++) {
        route.queuePages[index] = undefined;
        route.queueExtraDropped[index] = 0;
        route.queueCaptureEpochs[index] = 0;
    }
    route.queueReadIndex = 0;
    route.queueSize = 0;
    route.unreportedDrops = 0;
    route.acceptedRequestIds.fill(-1);
    route.acceptedCaptureEpochs.fill(-1);
    route.acceptedWriteIndex = 0;
}

function schedulePreviewDelivery(state: PreviewDeliveryState, route: PreviewRouteState): void {
    if (route.deliveryTimer !== null || route.queueSize === 0) {
        return;
    }
    route.deliveryTimer = setTimeout(() => {
        route.deliveryTimer = null;
        const index = route.queueReadIndex;
        const page = route.queuePages[index];
        const extraDroppedEvents = route.queueExtraDropped[index] ?? 0;
        const captureEpoch = route.queueCaptureEpochs[index] ?? 0;
        route.queuePages[index] = undefined;
        route.queueExtraDropped[index] = 0;
        route.queueCaptureEpochs[index] = 0;
        route.queueReadIndex = (route.queueReadIndex + 1) % PREVIEW_DELIVERY_QUEUE_CAPACITY;
        route.queueSize -= 1;

        const currentRoute = findPreviewRoute(state.routes, route.scope);
        if (page && currentRoute === route && captureEpoch === route.captureEpoch) {
            const preview = decodeYeastPreviewPage(page, extraDroppedEvents, captureEpoch);
            if (preview) {
                state.onBlock(preview);
            } else {
                accountPreviewDrops(route, page.count + page.droppedEvents + extraDroppedEvents);
            }
        }
        schedulePreviewDelivery(state, route);
    }, 0);
}

function enqueuePreviewPage(
    state: PreviewDeliveryState,
    route: PreviewRouteState,
    page: YeastPreviewPackedPage,
    captureEpoch: number
): void {
    if (route.queueSize === PREVIEW_DELIVERY_QUEUE_CAPACITY) {
        accountPreviewDrops(route, page.count + page.droppedEvents);
        return;
    }
    const index = (route.queueReadIndex + route.queueSize) % PREVIEW_DELIVERY_QUEUE_CAPACITY;
    route.queuePages[index] = page;
    route.queueExtraDropped[index] = route.unreportedDrops;
    route.queueCaptureEpochs[index] = captureEpoch;
    route.unreportedDrops = 0;
    route.queueSize += 1;
    schedulePreviewDelivery(state, route);
}

function evictOldestPreviewRoute(state: PreviewDeliveryState): void {
    for (const [rackId, rackRoutes] of state.routes) {
        const oldest = rackRoutes.entries().next().value;
        if (!oldest) {
            continue;
        }
        clearPreviewDelivery(oldest[1]);
        rackRoutes.delete(oldest[0]);
        state.routeCount -= 1;
        if (rackRoutes.size === 0) {
            state.routes.delete(rackId);
        }
        return;
    }
}

function removePreviewRoute(state: PreviewDeliveryState, scope: YeastPreviewScope, captureEpoch?: number): void {
    const rackRoutes = state.routes.get(scope.rackId);
    const route = rackRoutes?.get(scope.routeId);
    if (
        !rackRoutes ||
        !route ||
        route.scope.trackId !== scope.trackId ||
        (captureEpoch !== undefined && route.captureEpoch !== captureEpoch)
    ) {
        return;
    }
    clearPreviewDelivery(route);
    rackRoutes.delete(scope.routeId);
    state.routeCount -= 1;
    if (rackRoutes.size === 0) {
        state.routes.delete(scope.rackId);
    }
}

function getPreviewRoute(
    state: PreviewDeliveryState,
    scope: YeastPreviewScope,
    captureEpoch: number
): PreviewRouteState {
    const rackRoutes = state.routes.get(scope.rackId);
    const existing = rackRoutes?.get(scope.routeId);
    if (existing?.captureEpoch === captureEpoch && existing.scope.trackId === scope.trackId) {
        return existing;
    }
    if (existing) {
        clearPreviewDelivery(existing);
    } else if (state.routeCount === PREVIEW_ROUTE_CAPACITY) {
        evictOldestPreviewRoute(state);
    }
    const route = createPreviewRoute(scope, captureEpoch);
    const nextRackRoutes = rackRoutes ?? new Map<string, PreviewRouteState>();
    nextRackRoutes.set(scope.routeId, route);
    state.routes.set(scope.rackId, nextRackRoutes);
    if (!existing) {
        state.routeCount += 1;
    }
    return route;
}

function clearAllPreviewDelivery(state: PreviewDeliveryState): void {
    for (const rackRoutes of state.routes.values()) {
        for (const route of rackRoutes.values()) {
            clearPreviewDelivery(route);
        }
    }
    state.routes.clear();
    state.routeCount = 0;
}

function submitPreviewPage(state: PreviewDeliveryState, reply: YeastPreviewPageReply): void {
    const page = reply.page;
    const route = findPreviewRoute(state.routes, {
        rackId: page.rackId,
        routeId: page.routeId,
        trackId: page.trackId,
    });
    if (!route || route.scope.trackId !== page.trackId || reply.captureEpoch !== route.captureEpoch) {
        return;
    }
    if (!consumePreviewRequest(route, reply.requestId, reply.captureEpoch)) {
        accountPreviewDrops(route, page.count + page.droppedEvents);
        return;
    }
    enqueuePreviewPage(state, route, page, reply.captureEpoch);
}

export function createYeastPreviewDelivery({
    onBlock,
}: {
    onBlock: (preview: YeastPreviewBlock) => void;
}): YeastPreviewDelivery {
    const state: PreviewDeliveryState = {
        routes: new Map(),
        routeCount: 0,
        onBlock,
    };
    return {
        openRoute: (scope, captureEpoch) => getPreviewRoute(state, scope, captureEpoch),
        removeRoute: (scope) => {
            removePreviewRoute(state, scope);
        },
        releaseRoute: (binding) => {
            removePreviewRoute(state, binding, binding.captureEpoch);
        },
        rememberProcessedRequest: (handle, requestId, captureEpoch) => {
            if (findPreviewRoute(state.routes, handle.scope) !== handle) {
                return;
            }
            if (handle.captureEpoch !== captureEpoch) {
                return;
            }
            rememberPreviewRequest(handle, requestId, captureEpoch);
        },
        submitPage: (reply) => {
            submitPreviewPage(state, reply);
        },
        clear: () => {
            clearAllPreviewDelivery(state);
        },
    };
}
