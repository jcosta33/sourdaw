import { type ComponentType, type ReactElement } from 'react';

import { ChevronLeft } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

type RailBackBarProps = {
    title: string;
    onBack: (fromKeyboard: boolean) => void;
    icon?: ComponentType<{ className?: string }>;
    iconColor?: string;
};

export const RailBackBar = ({ title, onBack, icon: Icon, iconColor }: RailBackBarProps): ReactElement => (
    <Row shrink={false} className="h-[26px]">
        <Button
            variant="bare"
            size="bare"
            type="button"
            grow
            className="daw-ghost-edge -ml-px flex h-full justify-start gap-1 text-[12px] text-text-name hover:bg-choice-fill-hover hover:text-text-primary"
            onClick={(event) => onBack(event.detail === 0)}
            data-browser-back=""
            aria-label={`${title}, back`}
        >
            <ChevronLeft className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-left leading-4">{title}</span>
            {Icon ? <Icon className={`size-3.5 shrink-0 ${iconColor ?? 'text-muted-foreground/60'}`} /> : null}
        </Button>
    </Row>
);
