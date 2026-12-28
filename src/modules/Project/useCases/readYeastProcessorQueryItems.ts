import { trackStore } from '#/modules/Arrangement/stores';

import {
    MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH,
    type SemanticIndexEntity,
    type SemanticProjectQueryFilters,
} from '../models/SemanticProjectQuery';

import { readYeastDeviceControls } from './readYeastDeviceControls';
import { MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH, semanticProjectQueryBounding } from './semanticProjectQueryBounding';
import { semanticProjectQueryFilters } from './semanticProjectQueryFilters';
import { semanticProjectQueryItems } from './semanticProjectQueryItems';

export function readYeastProcessorQueryItems(filters: SemanticProjectQueryFilters, warnings: string[]) {
    const result = [];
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
                if (
                    track.id.length > MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH ||
                    device.id.length > MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH ||
                    processor.id.length > MAX_SEMANTIC_QUERY_OUTPUT_TEXT_LENGTH ||
                    id.length > MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH
                ) {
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
                    parameters: processor.parameters,
                    signature: '',
                    tags: [],
                    roles: [],
                    selected: false,
                    locked: false,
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

/** Resolve only a canonical scoped row ID, without making Yeast part of general object listings. */
export function readYeastProcessorQueryItemById(filters: SemanticProjectQueryFilters, warnings: string[]) {
    if (!filters.stableId || (filters.kind !== undefined && filters.kind !== 'yeast-processor')) return [];
    let identity: unknown;
    try {
        identity = JSON.parse(filters.stableId);
    } catch {
        return [];
    }
    if (
        !Array.isArray(identity) ||
        identity.length !== 2 ||
        typeof identity[0] !== 'string' ||
        !identity[0] ||
        typeof identity[1] !== 'string' ||
        !identity[1] ||
        JSON.stringify(identity) !== filters.stableId ||
        (filters.parentId !== undefined && filters.parentId !== identity[0])
    )
        return [];
    return readYeastProcessorQueryItems({ ...filters, kind: 'yeast-processor', parentId: identity[0] }, warnings);
}
