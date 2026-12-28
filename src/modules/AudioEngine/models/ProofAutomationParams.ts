/**
 * Proof's offline automation surface.
 *
 * The scheduled path posts a stable parameter id and frame-addressed segments to
 * the worklet instead of crossing the WASM string bridge once per quantum. The
 * ids come from the applied-parameter contract, whose Rust test pins them as
 * stable identities. Only the parameters in this table are schedulable offline;
 * a Proof parameter outside it keeps its existing parameter-level exemption.
 */
import contract from '../services/proofAppliedParameterContract.json';

export type ProofAutomationSegment = {
    startFrame: number;
    endFrame: number;
    startValue: number;
    endValue: number;
};

const outputGain = contract.parameters.find((parameter) => parameter.name === 'output_gain');
if (!outputGain) {
    throw new Error('Proof output_gain is missing from the applied parameter contract');
}

export const PROOF_AUTOMATION_PARAM_IDS: Readonly<Record<string, number>> = Object.freeze({
    output_gain: outputGain.id,
});

const automationParamIds: ReadonlySet<number> = new Set(Object.values(PROOF_AUTOMATION_PARAM_IDS));

export function proofAutomationParamId(name: string): number | null {
    if (!Object.hasOwn(PROOF_AUTOMATION_PARAM_IDS, name)) {
        return null;
    }
    const paramId = PROOF_AUTOMATION_PARAM_IDS[name];
    return paramId === undefined ? null : paramId;
}

export function isProofAutomationParamId(value: unknown): value is number {
    return typeof value === 'number' && automationParamIds.has(value);
}

function isFiniteAutomationValue(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function hasValidAutomationFrames(segment: Partial<ProofAutomationSegment>): boolean {
    const { startFrame, endFrame } = segment;
    return (
        isFiniteAutomationValue(startFrame) &&
        isFiniteAutomationValue(endFrame) &&
        Number.isInteger(startFrame) &&
        Number.isInteger(endFrame) &&
        startFrame >= 0 &&
        endFrame >= startFrame
    );
}

function isProofAutomationSegment(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const segment = value as Partial<ProofAutomationSegment>;
    return (
        hasValidAutomationFrames(segment) &&
        isFiniteAutomationValue(segment.startValue) &&
        isFiniteAutomationValue(segment.endValue)
    );
}

export function isProofAutomationSegments(value: unknown): value is ProofAutomationSegment[] {
    return Array.isArray(value) && value.length > 0 && value.every(isProofAutomationSegment);
}

export function proofAutomationValueAtFrame(segment: ProofAutomationSegment, frame: number): number {
    if (segment.endFrame <= segment.startFrame || frame >= segment.endFrame) {
        return segment.endValue;
    }
    if (frame === segment.startFrame) {
        return segment.startValue;
    }
    const fraction = (frame - segment.startFrame) / (segment.endFrame - segment.startFrame);
    return segment.startValue + (segment.endValue - segment.startValue) * fraction;
}
