import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { useTunerPanel } from '../hooks/useTunerPanel';

import {
    handleDisplayPageScroll,
    TunerGuideSection,
    TunerHeader,
    TunerPitchDisplaySection,
    TunerStatusAnnouncement,
    TunerTemperamentSection,
} from './TunerPanelSections';

export const TunerPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useTunerPanel(deviceId);
    return (
        <div className="@container h-full min-h-0">
            <section aria-label="Scoring tuner panel" className="scoring-faceplate flex h-full min-h-0 flex-col">
                <TunerStatusAnnouncement panel={panel} />
                <TunerHeader panel={panel} />
                <Stack
                    as="section"
                    aria-label="Tuner display and settings"
                    tabIndex={0}
                    onKeyDown={handleDisplayPageScroll}
                    grow
                    className="overflow-y-auto overscroll-y-contain outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-border-focus"
                >
                    <div className="mx-auto grid w-full max-w-5xl items-start gap-2 px-2 pb-2 @[570px]:grid-cols-[minmax(0,1fr)_minmax(14rem,0.55fr)]">
                        <TunerPitchDisplaySection panel={panel} />
                        <div className="grid min-w-0 gap-2">
                            <TunerTemperamentSection panel={panel} />
                            <TunerGuideSection />
                        </div>
                    </div>
                </Stack>
            </section>
        </div>
    );
};
