import { type AppAction } from '#/utils/handlerContract';

import { type PlaceInTime, placeInTimeByActionType } from '../models/PlaceInTimeByActionType';
import { isRuntimeActionType } from '../models/RuntimeAction';

export function readPlaceInTime(action: AppAction): PlaceInTime {
    return isRuntimeActionType(action.type) ? placeInTimeByActionType[action.type] : 'unread';
}
