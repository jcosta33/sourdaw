import { DawSegmentBar } from '#/components/daw/DawSegmentBar';
import { SourdawMark } from '#/components/daw/SourdawMark';
import { cn } from '#/utils/Styles/cn';

const NAME = 'line-clamp-2 max-w-full text-heading leading-[30px] text-text-primary wrap-anywhere';

type ProjectLoadingPanelProps = {
    /** The project being opened; empty when it has no name yet. */
    projectName: string;
    /** Says that the named project is being prepared; without it the name stands alone. */
    preparing?: boolean;
};

export const ProjectLoadingPanel = ({ projectName, preparing = false }: ProjectLoadingPanelProps) => {
    const showsPreparing = preparing && projectName !== '';
    const title = projectName === '' ? 'Setting up your session…' : projectName;

    return (
        <>
            <SourdawMark className="size-28" />
            {showsPreparing ? <p className="mt-5 text-[13px] text-text-tertiary">Preparing</p> : null}
            <h1 className={cn(NAME, showsPreparing ? 'mt-0.5' : 'mt-[18px]')}>{title}</h1>
            <DawSegmentBar className="mt-[22px]" />
        </>
    );
};
