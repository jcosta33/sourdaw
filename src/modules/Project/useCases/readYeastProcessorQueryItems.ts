import { trackStore } from '#/modules/Arrangement/stores';

import {
    MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH,
    type SemanticIndexEntity,
    type SemanticProjectIndexSnapshot,
    type SemanticProjectQueryFilters,
} from '../models/SemanticProjectQuery';

import { readYeastDeviceControls } from './readYeastDeviceControls';
import { MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH, semanticProjectQueryBounding } from './semanticProjectQueryBounding';
import { semanticProjectQueryFilters } from './semanticProjectQueryFilters';
import { semanticProjectQueryItems } from './semanticProjectQueryItems';

function identityFitsQuery(trackId: string, deviceId: string, processorId: string, id: string): boolean {
    return (
        trackId.length <= MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH &&
        deviceId.length <= MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH &&
        processorId.length <= MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH &&
        id.length <= MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH
    );
}

export function readYeastProcessorQueryItems(
    filters: SemanticProjectQueryFilters,
    warnings: string[],
    snapshot: SemanticProjectIndexSnapshot
) {
    const result = [];
    const lockedDevices = new Set(
        snapshot.entities
            .filter((entity) => entity.kind === 'device' && entity.locked && entity.trackId)
            .map((entity) => JSON.stringify([entity.trackId, entity.id]))
    );
    for (const track of trackStore.value?.tracks ?? []) {
        for (const device of track.devices) {
            if (device.type !== 'yeast' || (filters.parentId !== undefined && filters.parentId !== device.id)) {
                continue;
            }
            const rack = readYeastDeviceControls(device.id);
            if (!rack) {
                continue;
            }
            for (const [index, processor] of rack.processors.entries()) {
                const id = JSON.stringify([device.id, processor.id]);
                if (!identityFitsQuery(track.id, device.id, processor.id, id)) {
                    semanticProjectQueryBounding.pushWarning(
                        warnings,
                        'Some Yeast processor identities exceed semantic query limits and are unavailable.'
                    );
                    continue;
                }
                const entity: SemanticIndexEntity = {
                    id,
                    kind: 'yeast-processor',
                    parentId: device.id,
                    trackId: track.id,
                    deviceId: device.id,
                    processorId: processor.id,
                    processorType: processor.type,
                    name: processor.name,
                    bypassed: processor.bypassed,
                    rackIndex: index,
                    parameters: processor.parameters.map(({ effectiveValue, ...control }) => ({
                        ...control,
                        value: effectiveValue ?? control.value,
                    })),
                    signature: '',
                    tags: [],
                    roles: [],
                    selected: false,
                    locked: lockedDevices.has(JSON.stringify([track.id, device.id])),
                    deviceTypes: [],
                    deviceCategories: [],
                    routeFromIds: [],
                    routeToIds: [],
                    hasAutomation: false,
                };
                if (semanticProjectQueryFilters.entityMatchesFilters(entity, filters)) {
                    result.push(semanticProjectQueryItems.toQueryItem(entity, filters));
                }
            }
        }
    }
    return result;
}
