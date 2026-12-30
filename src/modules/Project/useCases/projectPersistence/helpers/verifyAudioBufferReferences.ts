import { notifyUser } from '#/utils/Notification/notifyUser';

import { publishMissingMediaScan } from './publishMissingMediaScan';
import { summarizeMissingMediaLabels } from './summarizeMissingMediaLabels';

/**
 * Scan the loaded project for audio references that resolve to nothing, and
 * publish the result as a durable record.
 *
 * Runs on every project-open path: boot restore (`loadProject`), recent-project
 * open and file import (`replaceProjectData`). The project still opens with
 * whatever media *did* resolve — best-effort open is the unanimous convention,
 * and the save side deliberately does not block either.
 *
 * The toast announces; `missingMediaStore` is what persists. A transient
 * notification is not a record — it cannot be counted, re-read, or acted on
 * once it fades, which is precisely the half that was missing.
 *
 * Publishing is unconditional, including the empty scan: a load that resolves
 * everything must clear the previous project's rows. Skipping the clean write
 * would leave a stale count that no longer describes the open project.
 */
export function verifyAudioBufferReferences(): void {
    const items = publishMissingMediaScan();
    if (items.length === 0) {
        return;
    }

    let repair = 're-import the audio files';
    if (items.some((item) => item.kind === 'loopStationSlot')) {
        repair = 'open Missing Media for details; Loop Station audio cannot be relinked here';
    }

    notifyUser(
        `Missing audio buffers for: ${summarizeMissingMediaLabels(items)} — ${repair}`,
        'warning'
    );
}
