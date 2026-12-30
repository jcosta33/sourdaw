import { type ReactNode } from 'react';

import { DawUnlitWindow } from './DawUnlitWindow';
import { SourdawMark } from './SourdawMark';

type DawFailureScreenProps = {
    title: string;
    titleId: string;
    /** What a person can do, said before the technical message. */
    intro?: string;
    /** The technical message, in a field it can be selected and copied from. */
    detail?: string;
    detailId?: string;
    /** A plain sentence after the message. */
    note?: string;
    /** The keys that lead out of this screen. */
    actions: ReactNode;
    role?: 'alert';
    titleStrip?: ReactNode;
};

const SENTENCE = 'mt-3.5 max-w-[440px] text-[13px] leading-[17px] text-balance text-text-secondary';

/** A whole screen that says what stopped. It takes everything it shows from its caller and reads no app state. */
export const DawFailureScreen = ({
    title,
    titleId,
    intro,
    detail,
    detailId,
    note,
    actions,
    role,
    titleStrip,
}: DawFailureScreenProps) => (
    <DawUnlitWindow titleStrip={titleStrip}>
        <section role={role} aria-labelledby={titleId} className="flex w-full flex-col items-center">
            <SourdawMark className="size-22" />
            <h1
                id={titleId}
                className="mt-[18px] max-w-[440px] text-heading leading-[30px] text-text-primary wrap-anywhere"
            >
                {title}
            </h1>
            {intro === undefined ? null : <p className={SENTENCE}>{intro}</p>}
            {detail === undefined ? null : (
                <p
                    id={detailId}
                    className="daw-recess mt-4 max-h-[142px] w-full max-w-[440px] overflow-y-auto rounded-md px-4 py-3.5 text-[13px] leading-[19px] text-text-secondary text-pretty select-text wrap-anywhere forced-colors:border"
                >
                    {detail}
                </p>
            )}
            {note === undefined ? null : <p className={SENTENCE}>{note}</p>}
            <div className="mt-[22px] flex flex-wrap justify-center gap-2">{actions}</div>
        </section>
    </DawUnlitWindow>
);
