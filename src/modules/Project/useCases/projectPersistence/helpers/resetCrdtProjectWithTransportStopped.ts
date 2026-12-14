import { resetCrdtProject } from '#/modules/CrdtDocument/useCases';

import {
    replaceCrdtProjectWithTransportStopped,
    type OutgoingProjectDisposition,
    type ReplacedProject,
    type SettledProjectReset,
} from './replaceCrdtProjectWithTransportStopped';

export type { OutgoingProjectDisposition, ReplacedProject };

/**
 * Replace the project with a fresh CRDT document, stopping transport whenever
 * the reset finds it rolling and saving closed takes into the outgoing project.
 */
export function resetCrdtProjectWithTransportStopped(
    name: string,
    onAuthorityReplaced: () => void,
    shouldContinue: () => boolean,
    outgoingProject: OutgoingProjectDisposition = 'save-closed-takes'
): Promise<SettledProjectReset> {
    return replaceCrdtProjectWithTransportStopped({
        replaceProject: (replaceAuthority, isQuietAtSwitch) =>
            resetCrdtProject(name, replaceAuthority, isQuietAtSwitch),
        onAuthorityReplaced,
        shouldContinue,
        outgoingProject,
    });
}
