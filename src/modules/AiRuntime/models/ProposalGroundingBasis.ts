import { type PerceptualConstraintReading } from './PerceptualConstraint';

/** How a command's one numeric value is shaped for structural inspection and diffs. */
export type ProposalGroundingValue = {
    argument: string;
    value: number;
    form: 'absolute' | 'relative';
    unit: 'dB' | null;
};

export type ProposalGroundingTarget = {
    argument: string;
    id: string;
};

/** Protections resolved when a request was admitted, independent of command grounding. */
export type ProposalProtectionFacts = {
    protectedUnchanged: Array<{ id: string; name: string }>;
    protectedControls: Array<{
        trackId: string;
        operations: string[];
        /** When present, every operation except these is protected. */
        exceptOperations?: string[];
    }>;
    /**
     * The perceptual constraints the chain's requests stated, as each compiled when it was admitted.
     * A refinement keeps them, never reading an earlier request's text against the project as it is now.
     */
    perceptualConstraints?: PerceptualConstraintReading;
};

/** One admitted request's resolved protections for replay across scheduled slices. */
export type BoundRequestProtections = {
    request: string;
    facts: ProposalProtectionFacts;
    resolvedTrackClauses: Array<{ start: number; end: number }>;
};
