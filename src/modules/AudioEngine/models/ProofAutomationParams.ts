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

export function isProofAutomationSegments(value: unknown): value is ProofAutomationSegment[] {
    if (!Array.isArray(value) || value.length === 0) {
        return false;
    }
    for (const candidate of value) {
        if (typeof candidate !== 'object' || candidate === null) {
            return false;
        }
        const segment = candidate as Partial<ProofAutomationSegment>;
        if (
            !Number.isInteger(segment.startFrame) ||
            !Number.isInteger(segment.endFrame) ||
            segment.startFrame! < 0 ||
            segment.endFrame! < segment.startFrame! ||
            !Number.isFinite(segment.startValue) ||
            !Number.isFinite(segment.endValue)
        ) {
            return false;
        }
    }
    return true;
}
