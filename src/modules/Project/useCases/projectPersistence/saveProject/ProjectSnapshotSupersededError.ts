/** A superseded snapshot cannot certify newer edits; only an explicit Save reports that interruption as failure. */
export class ProjectSnapshotSupersededError extends Error {
    constructor(
        message = '[saveProject] Project or audio changed during snapshot persistence: the project revision moved'
    ) {
        super(message);
        this.name = 'ProjectSnapshotSupersededError';
    }
}
