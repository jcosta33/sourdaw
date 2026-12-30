/**
 * Transfer-safe, revision-correlated model for one live graph mutation.
 *
 * The compiler owns the runtime form: callers may supply a structured-cloneable
 * value, but AudioEngine applies only its frozen compiled representation at the
 * main-thread graph boundary. Output and one-device topology transitions use
 * discriminated commands; worklet controls keep their existing owner until they
 * have an equivalent contract.
 */
/**
 * What a graph write is correlated against, so a stale one can be refused.
 *
 * Named on its own because more than one protocol carries it, and each of them
 * versions independently. A protocol that referenced the *containing* type's
 * `correlation` would have its own wire shape changed by a reshape here without
 * its own `schemaVersion` moving; referencing this type makes that a deliberate
 * decision at every call site instead.
 */
export type RuntimeGraphCorrelation = Readonly<{
    /** Expected live-engine revision immediately before this command applies. */
    appRevision: number;
    /** CRDT project revision that produced this graph view. */
    projectRevision: string;
}>;

export type RuntimeGraphDelta =
    RuntimeGraphOutputDelta | RuntimeGraphDeviceChainDelta | RuntimeGraphTrackStripInitializationDelta;

export type RuntimeGraphOutputDelta = Readonly<{
    schemaVersion: 1;
    command: 'set-track-output';
    correlation: RuntimeGraphCorrelation;
    /** Source first, then the non-terminal destination when there is one. */
    nodes: readonly RuntimeGraphDeltaNode[];
    edges: readonly [RuntimeGraphOutputEdge];
    /** This topology command has no continuous-control payload. */
    parameters: readonly [];
}>;

/**
 * One complete, ordered device-chain transition for a single project-owned
 * track. `before` guards the live graph; `after` guards the current CRDT
 * projection. Values and worklet messages deliberately remain outside this
 * topology-only protocol.
 */
export type RuntimeGraphDeviceChainDelta = Readonly<{
    schemaVersion: 1;
    command: 'replace-track-device-chain';
    correlation: Readonly<{
        /** Expected live-engine revision immediately before this command applies. */
        appRevision: number;
        /** CRDT project revision that produced the post-operation graph view. */
        projectRevision: string;
    }>;
    operation: 'add-device' | 'remove-device' | 'reorder-device' | 'replace-device-chain';
    before: RuntimeGraphDeltaNode;
    after: RuntimeGraphDeltaNode;
    /** Device topology changes never carry continuous values or worklet messages. */
    parameters: readonly [];
}>;

/**
 * One complete, immutable live-strip baseline. Unlike a mutation delta this
 * establishes a missing strip once; it never replays ordinary device writes.
 */
export type RuntimeGraphTrackStripInitializationDelta = Readonly<{
    schemaVersion: 1;
    command: 'initialize-track-strip';
    correlation: Readonly<{
        /** Expected live-engine revision immediately before this strip publishes. */
        appRevision: number;
        /** CRDT project revision that produced this complete strip snapshot. */
        projectRevision: string;
    }>;
    /** Source first, then the non-terminal output destination when there is one. */
    nodes: readonly RuntimeGraphDeltaNode[];
    output: RuntimeGraphInitializationOutput;
    /** Baseline topology binds parameter schema, never continuous values. */
    parameters: readonly [];
}>;

export type RuntimeGraphDeltaNode = Readonly<{
    id: string;
    kind: 'audio' | 'midi' | 'bus' | 'master' | 'folder' | 'vca';
    /** Ordered exactly as the owning project's device chain. */
    devices: readonly RuntimeGraphDeltaDevice[];
}>;

export type RuntimeGraphDeltaDevice = Readonly<{
    id: string;
    /** Device-factory type required by the live graph node. */
    type: string;
    /** Stable native-host instance identity for an external-plugin device. */
    externalInstanceId?: string;
    /** Sorted, stable parameter IDs; values are intentionally not transported by this topology command. */
    parameterIds: readonly string[];
}>;

/**
 * Composition-owned authority for comparing an opaque compiled revision with
 * the project snapshot that is current immediately before a live graph write.
 */
export type RuntimeGraphProjectRevisionValidator = (expectedProjectRevision: string) => boolean;

/**
 * Composition-owned authority for comparing a compiled topology with the
 * current project-owned track/device topology before the live graph changes.
 */
export type RuntimeGraphTopologyValidator = (nodes: readonly RuntimeGraphDeltaNode[]) => boolean;

export type RuntimeGraphOutputEdge = Readonly<{
    kind: 'output';
    sourceId: string;
    targetId: string;
}>;

export type RuntimeGraphInitializationOutput = Readonly<{
    kind: 'output';
    sourceId: string;
    targetId: string;
    /** Optional Toaster pad ownership, validated with the immutable output. */
    padBinding?: Readonly<{
        toasterParentTrackId: string;
        padIndex: number;
    }>;
}>;

export type RuntimeGraphDeltaResult =
    | Readonly<{
          acceptance: 'rejected';
          application: 'not-applied';
          reason: string;
      }>
    | Readonly<{
          acceptance: 'accepted';
          application: 'applied';
          correlation: RuntimeGraphCorrelation;
          runtimeRevision: number;
      }>
    | Readonly<{
          acceptance: 'accepted';
          application: 'needs-reconcile';
          /**
           * Whether the runtime attempted and failed to restore a live edge.
           * A failed compensation never claims the project graph was restored.
           */
          compensation: 'not-attempted' | 'failed';
          correlation: RuntimeGraphCorrelation;
          reason: string;
          runtimeRevision: number;
      }>;

/** Dedicated retirement admission carries the recreated device ids on success. */
export type RetiredCrumbsInitializationResult =
    | Readonly<{
          status: 'rehydrated';
          graph: Extract<RuntimeGraphDeltaResult, { application: 'applied' }>;
          deviceIds: readonly string[];
      }>
    | Readonly<{ status: 'retry' | 'discarded'; graph: Exclude<RuntimeGraphDeltaResult, { application: 'applied' }> }>;
