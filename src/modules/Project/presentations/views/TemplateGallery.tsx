import { type ReactElement, type ReactNode, useId, useState } from 'react';

import { DawTabStrip, getDawTabId } from '#/components/daw/DawTabStrip';
import { cn } from '#/utils/Styles/cn';

import { TemplateCard, type TemplateCardTemplate } from '../components/TemplateCard';
import { type GalleryFilter, TEMPLATE_TABS } from '../components/templateCategories';

import { TemplatePreviewThumb } from './TemplatePreviewThumb';

// Three cards of 180px and their two 16px gaps: any narrower and the summaries need a third line.
const DIALOG_COLUMNS = 'grid-cols-2 @min-[572px]:grid-cols-3 @min-[880px]:grid-cols-4';

// The launch shelf stands beside its start plate from 960px of window and takes the whole width below that. Stacked,
// its own width says how many fit; beside the plate the window does, because the start screen counts the rows from
// the same widths to size the pictures.
const LAUNCH_COLUMNS = 'grid-cols-2 max-[960px]:@min-[568px]:grid-cols-3 min-[960px]:grid-cols-4';

/** How the gallery is laid out in each place it stands. */
const LAYOUTS = {
    dialog: {
        // The cards scroll under the head row, which keeps their gutter so that both end on one line.
        headRow: '[scrollbar-gutter:stable] @min-[620px]:flex-row @min-[620px]:items-center',
        panel: 'min-h-0 flex-1 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]',
        tabs: '@min-[620px]:shrink-0',
        tabsBesideHeading: '@min-[620px]:ml-auto',
        templates: DIALOG_COLUMNS,
        demos: DIALOG_COLUMNS,
    },
    launch: {
        // No heading stands beside the tabs here, and whatever holds the gallery scrolls all of it.
        headRow: '',
        panel: '',
        tabs: '',
        tabsBesideHeading: '',
        templates: cn(LAUNCH_COLUMNS, 'min-[1180px]:grid-cols-5'),
        demos: LAUNCH_COLUMNS,
    },
} as const;

type TemplateGroupProps = {
    title: string;
    columns: string;
    format: 'template' | 'demo';
    templates: readonly TemplateCardTemplate[];
    onSelect: (templateId: string) => void;
    disabled: boolean;
};

const TemplateGroup = ({ title, columns, format, templates, onSelect, disabled }: TemplateGroupProps): ReactElement => (
    <section className="mt-6 first:mt-3.5">
        {/* The tabs say what the templates are; only the demos need a heading on screen, to stand apart. */}
        <h3 className={format === 'demo' ? 'mb-2.5 text-[13px] leading-[18px] text-muted-foreground' : 'sr-only'}>
            {title}
        </h3>
        <div className={cn('grid gap-x-4 gap-y-[18px]', columns)}>
            {templates.map((template) => (
                <TemplateCard
                    key={template.id}
                    template={template}
                    preview={<TemplatePreviewThumb templateId={template.id} format={format} />}
                    onSelect={onSelect}
                    disabled={disabled}
                />
            ))}
        </div>
    </section>
);

type TemplateGalleryProps = {
    templates: readonly TemplateCardTemplate[];
    onSelect: (templateId: string) => void;
    initialCategory?: GalleryFilter;
    disabled?: boolean;
    /** Sits on the left of the tabs row. */
    heading?: ReactNode;
    /** `launch` is the start screen's shelf: up to five templates and four demos across. */
    layout?: keyof typeof LAYOUTS;
    className?: string;
};

export const TemplateGallery = ({
    templates,
    onSelect,
    initialCategory = 'all',
    disabled = false,
    heading,
    layout = 'dialog',
    className,
}: TemplateGalleryProps): ReactElement => {
    const classes = LAYOUTS[layout];
    const [category, setCategory] = useState<GalleryFilter>(initialCategory);
    const tabsId = useId();
    const panelId = `${tabsId}-panel`;

    const visible = category === 'all' ? templates : templates.filter((template) => template.category === category);
    const starters = visible.filter((template) => template.category !== 'demo');
    const demos = visible.filter((template) => template.category === 'demo');

    return (
        <div className={cn('@container flex min-h-0 flex-col', className)}>
            <div className={cn('-m-2 flex shrink-0 flex-col items-start gap-3 overflow-hidden p-2', classes.headRow)}>
                {heading}
                <DawTabStrip
                    label="Template category"
                    idPrefix={tabsId}
                    items={TEMPLATE_TABS}
                    activeId={category}
                    onChange={setCategory}
                    panelId={panelId}
                    size="title"
                    tabClassName="px-[11px]"
                    className={cn('max-w-full', classes.tabs, heading ? classes.tabsBesideHeading : undefined)}
                />
            </div>
            {/* The padding leaves room for a card's hover fill and focus outline. */}
            <div
                id={panelId}
                role="tabpanel"
                aria-labelledby={getDawTabId(tabsId, category)}
                className={cn('@container -mx-2 p-2', classes.panel)}
            >
                {starters.length > 0 ? (
                    <TemplateGroup
                        title="Templates"
                        columns={classes.templates}
                        format="template"
                        templates={starters}
                        onSelect={onSelect}
                        disabled={disabled}
                    />
                ) : null}
                {demos.length > 0 ? (
                    <TemplateGroup
                        title="Demos"
                        columns={classes.demos}
                        format="demo"
                        templates={demos}
                        onSelect={onSelect}
                        disabled={disabled}
                    />
                ) : null}
            </div>
        </div>
    );
};
