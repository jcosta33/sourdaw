import {
    type LevainZoneTableBuilder,
    type LevainZoneTableRequest,
    type LevainZoneTables,
} from '../models/LevainZoneTables';

let configuredBuilder: LevainZoneTableBuilder | null = null;

/**
 * Binds the builder that computes a bank's zone tables off the render thread.
 * The composition root passes AudioEngine's, so Levain takes the Worker as an
 * injected collaborator rather than importing AudioEngine's use case itself.
 */
export function configureLevainZoneTableBuilder(builder: LevainZoneTableBuilder): void {
    configuredBuilder = builder;
}

function buildWithConfiguredBuilder(request: LevainZoneTableRequest, signal?: AbortSignal): Promise<LevainZoneTables> {
    if (configuredBuilder === null) {
        return Promise.reject(
            new Error(
                'configuredLevainZoneTableBuilder.build: no zone table builder is registered; call configureLevainZoneTableBuilder() from wireModuleEventBuses() in src/app/bootstrap.ts'
            )
        );
    }
    return configuredBuilder(request, signal);
}

/**
 * The builder every bank load hands the loader. With none configured the load
 * rejects: the render thread never computes the tables, so there is nothing to
 * fall back to.
 */
export const configuredLevainZoneTableBuilder = { build: buildWithConfiguredBuilder };
