import { externalLatencyReporters } from './externalLatencyReporters';
import {
    loadedExternalInstancePluginIds,
    loadedExternalInstancePortableIds,
    loadedExternalInstances,
} from './loadedExternalInstances';
import { tailRevisionsDuringLoad } from './tailRevisionsDuringLoad';

/** The load never went live: drop the loaded entry and its sink so a later activation loads afresh. */
export function dropUnpublishedLoad(instanceId: string): void {
    loadedExternalInstances.delete(instanceId);
    loadedExternalInstancePluginIds.delete(instanceId);
    loadedExternalInstancePortableIds.delete(instanceId);
    externalLatencyReporters.delete(instanceId);
    tailRevisionsDuringLoad.delete(instanceId);
}
