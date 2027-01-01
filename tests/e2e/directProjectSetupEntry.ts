import { trackStore } from '../../src/modules/Arrangement/stores';
import { getTrackById } from '../../src/modules/Arrangement/useCases';
import { captureUndoHistory, executeAppAction } from '../../src/modules/Command/useCases';
import { captureProjectRevision, getCrdtDoc } from '../../src/modules/CrdtDocument/useCases';
import { newProject as _newProject } from '../../src/modules/Project/useCases';

import type {
    DirectProjectSetupModule,
    ProjectInspectionModule,
    ProjectInspectionRecord,
    ProjectInspectionValue,
    TrackRenameAuthorityModule,
} from './directProjectSetupContract';

// Checked against the pure contract so both Node tooling and browser tsconfigs
// agree on the callable surface without crossing module-graph boundaries.
export const newProject: DirectProjectSetupModule['newProject'] = _newProject;

export const renameTrackWithCommitAuthority: TrackRenameAuthorityModule['renameTrackWithCommitAuthority'] = async (
    input
) => {
    let stagedName: string | undefined;
    await executeAppAction(
        { type: 'renameTrack', payload: { trackId: input.trackId, name: input.name } },
        {
            shouldCommit: () => {
                stagedName = getTrackById(input.trackId)?.name;
                return input.allowCommit;
            },
        }
    );
    return { stagedName };
};

function cloneRecord(value: object, ancestors: ReadonlySet<object>): ProjectInspectionRecord {
    if (ancestors.has(value)) {
        throw new TypeError('Project inspection cannot transport cyclic data');
    }
    const nextAncestors = new Set(ancestors).add(value);
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneValue(entry, nextAncestors)]));
}

function cloneValue(value: unknown, ancestors: ReadonlySet<object>): ProjectInspectionValue {
    if (
        value === null ||
        value === undefined ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        typeof value === 'number'
    ) {
        return value;
    }
    if (Array.isArray(value)) {
        if (ancestors.has(value)) {
            throw new TypeError('Project inspection cannot transport cyclic data');
        }
        const nextAncestors = new Set(ancestors).add(value);
        return value.map((entry) => cloneValue(entry, nextAncestors));
    }
    if (
        typeof value === 'object' &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    ) {
        return cloneRecord(value, ancestors);
    }
    throw new TypeError(`Project inspection cannot transport ${typeof value} data`);
}

export const inspectProject: ProjectInspectionModule['inspectProject'] = () => {
    const project = getCrdtDoc('root');
    const history = captureUndoHistory();
    return {
        project: project ? cloneRecord(project, new Set()) : null,
        trackProjection: trackStore.value ? cloneRecord(trackStore.value, new Set()) : null,
        revision: captureProjectRevision(),
        history: {
            past: history.past.map((entry) => cloneRecord(entry, new Set())),
            future: history.future.map((entry) => cloneRecord(entry, new Set())),
            undoTree: cloneValue(history.undoTree, new Set()),
        },
    };
};
