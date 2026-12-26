import { type ProjectContext } from '../../../models/ProjectContext';
import { escapeRegExp } from '../../../transformers/escapeRegExp';

import { getRetractionCues } from './getRetractionCues';
import { MASKED_REFERENCE_PATTERN, maskProjectReferences, PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { maskStatedNames } from './maskStatedNames';
import { restoreStandaloneRetractionCues } from './restoreStandaloneRetractionCues';
import { withoutEnclosedNames } from './withoutEnclosedNames';

/**
 * Replaces synthetic `clip` prefixes inserted by `maskProjectReferences` when the original text did not
 * write the word `clip` there, so masking a clip name (such as `"Lead"`) never fabricates an intent
 * phrase like `"rename clip"` during cancellation attribution.
 */
function blankSyntheticClipPrefix(rawText: string, maskedText: string): string {
    return maskedText.replaceAll(MASKED_REFERENCE_PATTERN, (match, offset: number) => {
        if (match.startsWith('clip') && rawText.slice(offset, offset + 4).toLowerCase() !== 'clip') {
            return PROJECT_REFERENCE_MASK_GLYPH.repeat(match.length);
        }
        return match;
    });
}

function getExtraProjectObjectNames(context: ProjectContext): string[] {
    const names = [
        ...context.tracks.flatMap((track) => track.devices.flatMap((device) => device.name ?? [])),
        ...(context.sections ?? []).map((section) => section.name),
        ...(context.markers ?? []).map((marker) => marker.name),
        ...(context.automationLanes ?? []).map((lane) => lane.name),
        ...(context.adjustmentLayers ?? []).map((layer) => layer.name),
    ];
    return Array.from(new Set(names))
        .filter((name) => name.length > 0 && getRetractionCues(name.toLocaleLowerCase()).length > 0)
        .toSorted((left, right) => right.length - left.length);
}

function maskExtraProjectNames(rawText: string, maskedText: string, context: ProjectContext): string {
    const extraNames = getExtraProjectObjectNames(context);
    if (extraNames.length === 0) {
        return maskedText;
    }
    const characters = maskedText.split('');
    for (const name of extraNames) {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'giu');
        for (const match of rawText.matchAll(pattern)) {
            characters.fill(PROJECT_REFERENCE_MASK_GLYPH, match.index, match.index + match[0].length);
        }
    }
    return characters.join('');
}

/** The text with every project object's name and every stated new-object name blanked outside standalone trailing retraction cues. */
export function maskObjectNames(text: string, context: ProjectContext, statedNames: readonly string[]): string {
    const maskedProject = maskExtraProjectNames(
        text,
        blankSyntheticClipPrefix(text, maskProjectReferences(text, context)),
        context
    );
    return restoreStandaloneRetractionCues(text, withoutEnclosedNames(maskStatedNames(maskedProject, statedNames)));
}
