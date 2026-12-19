import { desktopInvoke } from '#/utils/desktopBridge';

import { crumbsRecordingOwners } from '../../stores/crumbsRecordingStore';

import { getCrumbsRecordingState } from './getCrumbsRecordingState';
import { ensureNative } from './helpers';

import type { CrumbsLoadResult } from '../../models/CrumbsTypes';

export async function loadSample(instanceId: string, filePath: string): Promise<CrumbsLoadResult> {
    ensureNative('load_sample');
    const owner = crumbsRecordingOwners.get(instanceId);
    if (!owner) {
        throw new Error('Crumbs instance has no recording owner');
    }
    await owner.setup;
    function isCurrent(): boolean {
        return owner?.active === true && crumbsRecordingOwners.get(instanceId) === owner;
    }
    if (!isCurrent()) {
        throw new Error('Crumbs instance is no longer current');
    }
    const snapshot = owner.latest ?? (await getCrumbsRecordingState(instanceId));
    if (!isCurrent()) {
        throw new Error('Crumbs instance is no longer current');
    }
    const current = owner.latest ?? snapshot;
    if (!current || current.instance_id !== instanceId) {
        throw new Error('Crumbs native identity is unavailable');
    }
    const incarnation = current.instance_incarnation;
    const result = await desktopInvoke('load_sample', { instanceId, filePath, expectedIncarnation: incarnation });
    if (!isCurrent() || (owner.latest !== null && owner.latest.instance_incarnation !== incarnation)) {
        throw new Error('Crumbs instance is no longer current');
    }
    return result as CrumbsLoadResult;
}
