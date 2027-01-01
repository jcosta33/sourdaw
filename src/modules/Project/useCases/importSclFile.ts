import {
    describeAppActionRefusal,
    executeAppAction,
    isAppActionCommittedError,
    isAppActionConflictError,
} from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { parseScl } from '../repositories/nativeTuning/parseScl';
import { projectStore } from '../stores/projectStore';

import { pickFiles } from './fileDialog';
import { captureProjectTransitionAuthority } from './projectPersistence/captureProjectTransitionAuthority';

let latestImportRequest = 0;

function handleImportSclError(error: unknown, isCurrent: () => boolean): void {
    if (!isCurrent()) {
        return;
    }
    if (isAppActionConflictError(error)) {
        notifyUser(describeAppActionRefusal('setProjectTuning'), 'warning');
        return;
    }
    if (isAppActionCommittedError(error)) {
        notifyUser('Imported scale was stored, but follow-up bookkeeping failed', 'warning');
        console.error('Scala import error:', error);
        return;
    }
    notifyUser('Failed to import Scala file', 'error');
    console.error('Scala import error:', error);
}

function createImportAuthority(): () => boolean {
    const request = ++latestImportRequest;
    const authority = captureProjectTransitionAuthority();
    const projectIdentity = captureProjectIdentity();
    const initialized = projectStore.value?.initialized;
    return () =>
        request === latestImportRequest &&
        authority.isCurrent() &&
        captureProjectIdentity() === projectIdentity &&
        projectStore.value?.initialized === initialized;
}

export async function importSclFile(): Promise<void> {
    const isCurrent = createImportAuthority();
    if (!isCurrent()) {
        return;
    }

    try {
        const paths = await pickFiles({
            multiple: false,
            filters: [{ name: 'Scala', extensions: ['scl'] }],
        });
        if (!isCurrent() || !paths || paths.length === 0) {
            return;
        }

        const firstFile = paths[0];
        if (!firstFile) {
            return;
        }

        const content = await firstFile.text();
        if (!isCurrent()) {
            return;
        }

        const parsed = await parseScl(content);
        if (!isCurrent()) {
            return;
        }
        if (parsed.status === 'invalid') {
            if (isCurrent()) {
                notifyUser(`Failed to import Scala file at line ${parsed.error.line}: ${parsed.error.reason}`, 'error');
            }
            return;
        }
        const result = parsed.scale;

        const project = projectStore.value;
        if (!project || !isCurrent()) {
            return;
        }

        const commitState = { committed: false };
        await executeAppAction(
            {
                type: 'setProjectTuning',
                payload: {
                    tuning: {
                        name: result.name || result.description || 'Custom Scale',
                        frequencies: [...result.frequencies],
                    },
                },
            },
            {
                source: 'manual',
                shouldExecute: isCurrent,
                shouldCommit: isCurrent,
                onCommitted: () => {
                    commitState.committed = true;
                },
            }
        );
        if (!commitState.committed || !isCurrent()) {
            return;
        }

        // No instrument consumes the project tuning table (the old engine
        // forwarding posted 'tuning-table' to a set_param arm no Rust side
        // implemented), so the notice may claim storage only — never a retune
        // (#4675).
        notifyUser(
            `Imported scale "${result.name || 'Custom'}" — stored on the project; no instrument consumes project tuning yet`,
            'success'
        );
    } catch (error) {
        handleImportSclError(error, isCurrent);
    }
}
