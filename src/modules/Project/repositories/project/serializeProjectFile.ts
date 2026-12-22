import { type ProjectData } from '../../models/ProjectData';

/** The project does not fit in one string, so no `.sourdaw` file can hold it:
 * packed audio passes V8's string ceiling after some minutes of it (#3778). */
export class ProjectFileTooLargeError extends Error {
    constructor(cause: unknown) {
        super('The project is too large for one project file', { cause });
        this.name = 'ProjectFileTooLargeError';
    }
}

/** The text of a `.sourdaw` file. */
export function serializeProjectFile(data: ProjectData): string {
    try {
        return JSON.stringify(data, null, 2);
    } catch (error) {
        if (error instanceof RangeError) {
            throw new ProjectFileTooLargeError(error);
        }
        throw error;
    }
}
