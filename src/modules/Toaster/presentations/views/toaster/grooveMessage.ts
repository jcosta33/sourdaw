import { type ToasterPatternGrooveStatus } from '../../../useCases/getToasterPatternGrooveStatus';

type GrooveMessage = {
    /** The line about the groove, whatever its state. */
    grooveStatusMessage: string;
    /** Something is wrong: it is shown in the sequence tool row. */
    grooveProblem: string | undefined;
    /** Nothing is wrong: it describes the groove controls. */
    grooveNote: string | undefined;
};

function getProblemText(status: ToasterPatternGrooveStatus): string | undefined {
    if (status.status === 'unsupported') {
        return `${status.templateName} is not supported by this pattern grid.`;
    }
    if (status.status === 'missing-template') {
        return `Assigned groove ${status.templateId} is missing.`;
    }
    if (status.status === 'invalid-consumer') {
        return 'This pattern has an invalid groove identity.';
    }
    if (status.status === 'state-unavailable') {
        return 'Groove state is unavailable.';
    }
    return undefined;
}

function asProblem(problem: string): GrooveMessage {
    return { grooveStatusMessage: problem, grooveProblem: problem, grooveNote: undefined };
}

export function getGrooveMessage(
    status: ToasterPatternGrooveStatus,
    failure: { patternId: string; message: string } | null,
    activePatternId: string | undefined
): GrooveMessage {
    if (failure !== null && failure.patternId === activePatternId) {
        return asProblem(failure.message);
    }
    const problem = getProblemText(status);
    if (problem !== undefined) {
        return asProblem(problem);
    }
    const note =
        status.status === 'ready'
            ? `${status.templateName} is compatible with this pattern.`
            : 'Straight timing is active; no groove is assigned.';
    return { grooveStatusMessage: note, grooveProblem: undefined, grooveNote: note };
}
