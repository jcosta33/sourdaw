import { type ReactElement, type ReactNode, useId, useState } from 'react';

import { DawTabStrip, getDawTabId } from '#/components/daw/DawTabStrip';
import { cn } from '#/utils/Styles/cn';

import { TemplateCard, type TemplateCardTemplate } from '../components/TemplateCard';
import { type GalleryFilter, TEMPLATE_TABS } from '../components/templateCategories';

import { TemplatePreviewThumb } from './TemplatePreviewThumb';

const COLUMN_CLASSES = {
    2: 'grid-cols-2',
    // Three cards of 180px and their two 16px gaps: any narrower and the summaries clip.
    3: 'grid-cols-2 @min-[572px]:grid-cols-3',
    4: 'grid-cols-2 @min-[572px]:grid-cols-3 @min-[880px]:grid-cols-4',
} as const;

type Columns = keyof typeof COLUMN_CLASSES;

type TemplateGroupProps = {
    title: string;
    caption: string;
    columns: Columns;
    format: 'template' | 'demo';
    templates: readonly TemplateCardTemplate[];
    onSelect: (templateId: string) => void;
    disabled: boolean;
};

const TemplateGroup = ({
    title,
    caption,
    columns,
    format,
    templates,
    onSelect,
    disabled,
}: TemplateGroupProps): ReactElement => (
    <section className="mt-6 first:mt-3.5">
        <div className="mb-2.5 flex items-baseline gap-2.5">
            <h3 className="text-[13px] leading-[18px] text-muted-foreground">{title}</h3>
            <p className="min-w-0 truncate text-[11px] leading-[15px] text-text-tertiary">{caption}</p>
        </div>
        <div className={cn('grid gap-x-4 gap-y-[18px]', COLUMN_CLASSES[columns])}>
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
    /** How many templates stand side by side when there is room. */
    templatesAcross?: Columns;
    /** How many demos stand side by side when there is room. */
    demosAcross?: Columns;
    className?: string;
};

export const TemplateGallery = ({
    templates,
    onSelect,
    initialCategory = 'all',
    disabled = false,
    heading,
    templatesAcross = 4,
    demosAcross = 4,
    className,
}: TemplateGalleryProps): ReactElement => {
    const [category, setCategory] = useState<GalleryFilter>(initialCategory);
    const tabsId = useId();
    const panelId = `${tabsId}-panel`;

    const visible = category === 'all' ? templates : templates.filter((template) => template.category === category);
    const starters = visible.filter((template) => template.category !== 'demo');
    const demos = visible.filter((template) => template.category === 'demo');

    return (
        <div className={cn('@container flex min-h-0 flex-col', className)}>
            {/* The row keeps the scroll area's gutter, so the tabs and the cards end on the same line. */}
            <div
                className={cn(
                    '-m-2 flex shrink-0 flex-col items-start gap-3 overflow-hidden p-2 [scrollbar-gutter:stable]',
                    '@min-[620px]:flex-row @min-[620px]:items-center'
                )}
            >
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
                    className={cn('max-w-full @min-[620px]:shrink-0', heading ? '@min-[620px]:ml-auto' : undefined)}
                />
            </div>
            {/* The padding leaves room for a card's hover fill and focus outline. */}
            <div
                id={panelId}
                role="tabpanel"
                aria-labelledby={getDawTabId(tabsId, category)}
                className="@container -mx-2 min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-2 [scrollbar-gutter:stable]"
            >
                {starters.length > 0 ? (
                    <TemplateGroup
                        title="Templates"
                        caption="Pre-baked recipes"
                        columns={templatesAcross}
                        format="template"
                        templates={starters}
                        onSelect={onSelect}
                        disabled={disabled}
                    />
                ) : null}
                {demos.length > 0 ? (
                    <TemplateGroup
                        title="Demos"
                        caption="Hear what's cooking"
                        columns={demosAcross}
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
