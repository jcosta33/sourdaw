import { getExecutableAppActionEffect } from '#/modules/Command/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';

type ActionEffect = NonNullable<ReturnType<typeof getExecutableAppActionEffect>>;
type EffectDimension = ActionEffect['dimensions'][number];

/** Writes that change how the material sounds. Monitoring is left out: a mute or a solo decides what plays. */
const SOUND_ONLY_DIMENSIONS: ReadonlySet<EffectDimension> = new Set([
    'processing',
    'routing',
    'automation',
    'master',
    'cosmetic',
    'protection',
]);

function keepsOperationPerformance(operation: string): boolean {
    // Command declares a Yeast rack edit as processing, but its processors arpeggiate, repeat and shift notes.
    if (Object.hasOwn(getYeastHandlers(), operation)) {
        return false;
    }
    const effect = getExecutableAppActionEffect(operation);
    if (effect === null) {
        return false;
    }
    // Waking a folder's live strips reaches outside the project and changes nothing a render plays.
    const conditional = (effect.conditional ?? []).filter((entry) => entry.when !== 'folder-strip-activation');
    const dimensions = [...effect.dimensions, ...conditional.map((entry) => entry.dimension)];
    return dimensions.every((dimension) => SOUND_ONLY_DIMENSIONS.has(dimension));
}

/** Whether a batch of these operations leaves what plays, and when, as it was. */
export function keepsPerformance(operations: readonly string[]): boolean {
    return operations.every(keepsOperationPerformance);
}
