import { writeFileBytes } from '#/utils/desktopBridge';

import { type ProjectData } from '../../models/ProjectData';
import { serializeProjectFile } from '../project/serializeProjectFile';

import { isNativeAvailable } from './helpers';

/**
 * Save a project to the native filesystem.
 *
 * @param path - Absolute path to save the .sourdaw file
 * @param projectData - Serialized project state (the same JSON structure used by localStorage)
 */
export async function saveProjectToFile(path: string, projectData: ProjectData): Promise<void> {
    if (!isNativeAvailable()) {
        throw new Error('Sourdaw desktop bridge is not available');
    }
    const json = serializeProjectFile(projectData);
    const bytes = new TextEncoder().encode(json);
    await writeFileBytes({ path, bytes });
}
