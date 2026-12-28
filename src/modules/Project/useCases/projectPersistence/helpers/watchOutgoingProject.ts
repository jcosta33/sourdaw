import { captureDurableDocumentWitness, capturePendingProjectWriteWitness } from '#/modules/CrdtDocument/useCases';
import { countSettledTakes, isTransportIdle } from '#/modules/Transport/useCases';

import { projectStore } from '../../../stores/projectStore';

import { pluginStateEditCount } from '../saveProject/pluginStateEditCount';

import { retainedProjectTransition } from './retainedProjectTransition';

/**
 * Tell whether the open project is still what the join left after its pre-save,
 * up to the switch itself.
 * `takesAtSave` is the settled-take count read before that save.
 */
export function watchOutgoingProject(takesAtSave: number, outgoingProject: 'save-closed-takes' | 'discard') {
    // The content-addressed heads ignore a transient store flush that changes no
    // project content, such as the loading flag.
    const contentAtWatch = captureDurableDocumentWitness();
    // A public project setter updates its store now but flushes the document
    // write on the next frame. Capture durable pending values before that
    // frame can land, so a direct setter after this baseline is not invisible
    // while the dirty flag is already true.
    const pendingWritesAtWatch = capturePendingProjectWriteWitness();
    const dirtyAtWatch = projectStore.value?.dirty === true;
    // A successful save is clean when it returns. If it is dirty by the time
    // this baseline is taken, something changed while the save was finishing
    // and is not in the saved copy. Don't Save is dirty by design; only an edit
    // after this baseline is a later one.
    let edited = outgoingProject === 'save-closed-takes' && dirtyAtWatch;
    const pendingOutgoingEditAtWatch = retainedProjectTransition.hasPendingOutgoingEdit();
    // A hosted plugin changes its own state outside the project document until the next save.
    const pluginEditsAtWatch = pluginStateEditCount.read();

    function hasLaterTake(): boolean {
        return countSettledTakes() !== takesAtSave;
    }

    function hasLaterEdit(): boolean {
        // A rolling transport refuses the switch by itself, and the take it records is counted.
        if (!isTransportIdle()) {
            return false;
        }
        edited ||=
            (projectStore.value?.dirty === true && !dirtyAtWatch) ||
            (retainedProjectTransition.hasPendingOutgoingEdit() && !pendingOutgoingEditAtWatch) ||
            pluginStateEditCount.read() !== pluginEditsAtWatch ||
            capturePendingProjectWriteWitness() !== pendingWritesAtWatch ||
            captureDurableDocumentWitness() !== contentAtWatch;
        return edited;
    }

    return {
        isUnchanged: (): boolean => !hasLaterTake() && !hasLaterEdit(),
        /** Why the join must tell the user it stopped, or null when nothing here stopped it. */
        stopNotice: (): string | null => {
            if (hasLaterTake()) {
                return 'Joining stopped because a recording finished while the shared project was opening. Your project is still open.';
            }
            if (edited) {
                return 'Joining stopped because your project changed while the shared project was opening. Your project is still open.';
            }
            return null;
        },
    };
}
