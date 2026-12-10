import {
    getExecutableAppActionGroundingRules,
    type getExecutableAppActionGroundingCatalog,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { type ActionPromptScope } from './promptScope';
import { readActionClause } from './readActionClause';
import { refuseUndeclaredTimePhrases } from './refuseUndeclaredTimePhrases';

type DeclaredTimeQualifierInput = {
    actionName: string;
    actionScope: ActionPromptScope;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    context: ProjectContext;
    prompt: string;
};

type ClauseObjectNames = Parameters<typeof refuseUndeclaredTimePhrases>[2];

/** The names a clause may state: sections and markers as places, and the tracks, clips, devices and groups. */
function readClauseObjectNames(context: ProjectContext): ClauseObjectNames {
    const sections = context.sections ?? [];
    const markers = context.markers ?? [];
    const vcaGroups = context.vcaGroups ?? [];
    const objects = [
        ...context.tracks.flatMap((track) => [
            track.name,
            ...track.clips.map((clip) => clip.name),
            ...track.devices.flatMap((device) => device.name ?? []),
        ]),
        ...vcaGroups.map((group) => group.name),
    ];
    return { places: [...sections, ...markers].map((place) => place.name), objects };
}

/** The time guard for an action that declares the time phrases it can honour; null for any other action. */
export function groundDeclaredTimeQualifiers({
    actionName,
    actionScope,
    catalog,
    context,
    prompt,
}: DeclaredTimeQualifierInput): string | null {
    const rules = getExecutableAppActionGroundingRules(actionName);
    const declared = rules?.timeQualifiers;
    if (declared === undefined) {
        return null;
    }
    const clause = actionScope.actionClause ?? readActionClause({ prompt, actionScope, catalog });
    return refuseUndeclaredTimePhrases(
        { declared, argument: rules?.timeArgument },
        clause.text,
        readClauseObjectNames(context)
    );
}
