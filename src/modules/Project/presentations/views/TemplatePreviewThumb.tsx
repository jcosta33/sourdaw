import { type CSSProperties, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { drawBeatLines, drawTemplatePicture } from '../components/templatePictures/drawTemplatePicture';
import { getTemplatePicture } from '../components/templatePictures/templatePictures';

// A screen that knows how much room it has to give says so in `--picture-growth`; elsewhere the pictures grow a
// little with a tall window. A card too narrow for its text takes `--summary-third-line` out of its picture.
const FORMATS = {
    template: {
        size: { width: 200, height: 152 },
        className:
            'h-[calc(152px-var(--summary-third-line,0px)+var(--picture-growth,clamp(0px,(100dvh-900px)/3,72px)))]',
    },
    demo: {
        size: { width: 254, height: 176 },
        className:
            'h-[calc(176px-var(--summary-third-line,0px)+var(--picture-growth,clamp(0px,(100dvh-900px)/3,72px)))]',
    },
} as const;

const PICTURE_CLASS = cn(
    'relative block overflow-hidden rounded-[4px] shadow-[var(--shadow-picture)] group-disabled:shadow-none',
    'bg-[radial-gradient(ellipse_78%_92%_at_50%_58%,color-mix(in_oklab,var(--picture-colour,var(--color-picture-ground))_var(--picture-tint),var(--color-picture-ground)),var(--color-picture-ground))]',
    'text-[color:color-mix(in_oklab,var(--picture-colour,var(--color-picture-mix))_62%,var(--color-picture-mix))]',
    'forced-colors:border forced-colors:border-[CanvasText] forced-colors:bg-none forced-colors:text-[CanvasText]'
);

type TemplatePreviewThumbProps = {
    templateId: string;
    format: keyof typeof FORMATS;
};

function pictureStyle(colour: string): CSSProperties & { '--picture-colour': string } {
    return { '--picture-colour': colour };
}

/** A template drawn as two bars of its own tracks, or bare beat lines when it has none. */
export const TemplatePreviewThumb = ({ templateId, format }: TemplatePreviewThumbProps): ReactElement => {
    const picture = getTemplatePicture(templateId);
    const { size, className } = FORMATS[format];

    let marks: ReturnType<typeof drawTemplatePicture> = [];
    let style: CSSProperties | undefined;
    if (picture) {
        marks = drawTemplatePicture(picture.lanes, size);
        style = pictureStyle(picture.colour);
    }

    return (
        <span aria-hidden="true" className={cn(PICTURE_CLASS, className)} style={style}>
            <svg
                viewBox={`0 0 ${size.width} ${size.height}`}
                preserveAspectRatio="none"
                fill="none"
                className="absolute inset-0 size-full forced-colors:[&_path]:opacity-100"
            >
                <path
                    d={drawBeatLines(size)}
                    className="stroke-picture-beat forced-colors:stroke-[CanvasText]"
                    vectorEffect="non-scaling-stroke"
                />
                {marks.map((mark) => (
                    <path
                        key={mark.id}
                        d={mark.d}
                        opacity={mark.opacity}
                        fill={mark.paint === 'fill' ? 'currentColor' : 'none'}
                        stroke={mark.paint === 'stroke' ? 'currentColor' : 'none'}
                        strokeWidth={mark.strokeWidth}
                        vectorEffect="non-scaling-stroke"
                    />
                ))}
            </svg>
        </span>
    );
};
