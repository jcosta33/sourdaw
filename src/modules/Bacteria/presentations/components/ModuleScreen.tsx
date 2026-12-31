import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type BacteriaBand } from '../../models/BacteriaPatch';
import { type BacteriaModuleId } from '../helpers/drawModulePicture';
import { filterAxisPosition } from '../helpers/filterPicture';

import { ModulePicture } from './ModulePicture';

const PICTURE_WIDTH = 162;
const PICTURE_HEIGHT = 158;
/** The Filter's picture leaves the foot of the screen to its frequency labels. */
const FILTER_PICTURE_HEIGHT = 142;
const SCREEN_INSET = 16;

const LABEL_CLASS_NAME = 'absolute top-[171px] text-[11px] leading-[14px] text-screen-label tabular-nums';

const FrequencyLabels = (): ReactElement => (
    <>
        <span className={LABEL_CLASS_NAME} style={{ left: SCREEN_INSET }}>
            20
        </span>
        <span
            className={cn(LABEL_CLASS_NAME, '-translate-x-1/2')}
            style={{ left: SCREEN_INSET + filterAxisPosition(1000) * PICTURE_WIDTH }}
        >
            1k
        </span>
        <span className={cn(LABEL_CLASS_NAME, 'whitespace-nowrap')} style={{ right: SCREEN_INSET }}>
            20 kHz
        </span>
    </>
);

type ModuleScreenProps = { moduleId: BacteriaModuleId; band: BacteriaBand; enabled: boolean };

/** The chosen module's picture. The controls beside it speak every value it draws, so it is decorative. */
export const ModuleScreen = ({ moduleId, band, enabled }: ModuleScreenProps): ReactElement => (
    <div
        aria-hidden="true"
        data-module-screen=""
        className={cn('daw-screen relative size-[194px] shrink-0 overflow-clip rounded-[3px]', FORCED_EDGE_CLASS_NAME)}
    >
        <div className="absolute top-[18px] left-4 flex">
            <ModulePicture
                moduleId={moduleId}
                band={band}
                width={PICTURE_WIDTH}
                height={moduleId === 'filter' ? FILTER_PICTURE_HEIGHT : PICTURE_HEIGHT}
                size="large"
                enabled={enabled}
            />
        </div>
        {moduleId === 'filter' ? <FrequencyLabels /> : null}
    </div>
);
