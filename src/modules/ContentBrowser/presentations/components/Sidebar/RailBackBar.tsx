import { type ComponentType, type ReactElement, useId } from 'react';

import { ChevronLeft } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

type RailBackBarProps = {
    title: string;
    onBack: () => void;
    icon?: ComponentType<{ className?: string }>;
    iconColor?: string;
};

export const RailBackBar = ({ title, onBack, icon: Icon, iconColor }: RailBackBarProps): ReactElement => {
    const titleId = useId();

    return (
        <Row shrink={false} className="h-[26px]">
            <Button
                variant="bare"
                size="bare"
                type="button"
                grow
                className="-ml-px flex h-full justify-start gap-1 text-[12px] text-foreground"
                onClick={onBack}
                aria-label="Back"
                aria-describedby={titleId}
            >
                <ChevronLeft className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span id={titleId} className="min-w-0 flex-1 truncate text-left leading-4">{title}</span>
                {Icon ? <Icon className={`size-3.5 shrink-0 ${iconColor ?? 'text-muted-foreground/50'}`} /> : null}
            </Button>
        </Row>
    );
};
