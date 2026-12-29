import { clone, type Doc } from '@automerge/automerge';

import { detachAutomergeJsonValue } from './automergeStorageJsonValue';

import type { AutomergeStorageMutableDoc } from './automergeStorageProtocolTypes';
import type { AutomergeStorageDecoderState, AutomergeStoragePreview } from './automergeStorageTypes';

export type AutomergeStoragePreviewContext = {
    readonly documents: Map<string, Doc<AutomergeStorageMutableDoc>>;
    readonly values: Map<object, unknown>;
    readonly metadata: Map<object, unknown>;
    released: boolean;
};

let activeAutomergeStoragePreview: AutomergeStoragePreviewContext | null = null;

export function getActiveAutomergeStoragePreview(): AutomergeStoragePreviewContext | null {
    return activeAutomergeStoragePreview;
}

export function clonePreviewValue<Value>(value: Value): Value {
    if (value === undefined) {
        return value;
    }
    return detachAutomergeJsonValue(value);
}

type DecoderStateSwap = (context: AutomergeStoragePreviewContext) => () => void;

const decoderStateSwaps = new Set<DecoderStateSwap>();

/**
 * A preview keeps its own decoder state per adapter across its scopes: a value
 * the preview decoded in one scope is cached, so a later scope's write must
 * find the state that decode produced. The first scope starts from the live
 * state, which is what every hook read before adapters declared their state.
 */
function createDecoderStateSwap(state: AutomergeStorageDecoderState<unknown>): DecoderStateSwap {
    const previewStates = new WeakMap<AutomergeStoragePreviewContext, { readonly value: unknown }>();
    return (context) => {
        const liveState = state.capture();
        const previewState = previewStates.get(context);
        if (previewState) {
            state.restore(previewState.value);
        }
        return () => {
            previewStates.set(context, { value: state.capture() });
            state.restore(liveState);
        };
    };
}

export function registerAutomergeStorageDecoderStateSwap(state: AutomergeStorageDecoderState<unknown>): void {
    decoderStateSwaps.add(createDecoderStateSwap(state));
}

export function createAutomergeStoragePreview(
    sourceDocuments: ReadonlyMap<string, Doc<AutomergeStorageMutableDoc>>
): AutomergeStoragePreview {
    const documents = new Map<string, Doc<AutomergeStorageMutableDoc>>();
    for (const [docId, document] of sourceDocuments) {
        documents.set(docId, clone(document));
    }
    const context: AutomergeStoragePreviewContext = {
        documents,
        values: new Map(),
        metadata: new Map(),
        released: false,
    };

    return {
        getDocument(docId): Readonly<Record<string, unknown>> | undefined {
            if (context.released) {
                return undefined;
            }
            const document = context.documents.get(docId);
            return document ? clonePreviewValue(document) : undefined;
        },
        release(): void {
            context.released = true;
            context.documents.clear();
            context.values.clear();
            context.metadata.clear();
        },
        scope<Result>(callback: () => Result): Result {
            if (context.released) {
                throw new Error('Automerge storage preview has been released');
            }
            if (activeAutomergeStoragePreview && activeAutomergeStoragePreview !== context) {
                throw new Error('Another Automerge storage preview is already active');
            }
            const previous = activeAutomergeStoragePreview;
            activeAutomergeStoragePreview = context;
            const swapOuts: (() => void)[] = [];
            try {
                // Only the outermost entry swaps: a nested scope of the same
                // preview already runs on the preview's adapter state.
                if (previous === null) {
                    for (const swapIn of decoderStateSwaps) {
                        swapOuts.push(swapIn(context));
                    }
                }
                return callback();
            } finally {
                for (const swapOut of swapOuts.toReversed()) {
                    swapOut();
                }
                activeAutomergeStoragePreview = previous;
            }
        },
    };
}
