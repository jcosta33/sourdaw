import { resolveLevelFields, TRACK_FADER_LAW } from '#/utils/audioLevelLaw';
import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';
import { clampTrackGain } from '../useCases/setTrackGainPan/clampTrackGain';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

export function projectTrackGain(action: ActionOf<'setTrackGain'>, projected: Track): void {
    // A batch that lowers the same fader twice has to compound: the second
    // action's `deltaDb` is relative to what the first one left behind, not
    // to what the store held before the batch began.
    const resolved = resolveLevelFields(
        {
            linear: action.payload.gain,
            absoluteDb: action.payload.gainDb,
            deltaDb: action.payload.deltaDb,
        },
        projected.gain,
        TRACK_FADER_LAW
    );
    // The writer clamps a resolved gain on write (`clampTrackGain`), so the
    // projection must clamp it too, the same way the clip gain entry clamps
    // its own resolved gain — otherwise a later action in the batch would
    // plan against a gain the store could never actually hold.
    if (resolved.ok) {
        projected.gain = clampTrackGain(resolved.linear);
    }
}
