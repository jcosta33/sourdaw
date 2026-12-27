import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { Input } from '../../ui/input';
import { DawCompactSelect } from '../DawCompactSelect';
import { DawCompactTextarea } from '../DawCompactTextarea';
import { DawSearchInput } from '../DawSearchInput';

// Forced colours drop a field's inset shadow, so the forced edge is what draws its outline. Each shared field
// must carry every token of it on the element that has the edge.
const FORCED_EDGE_TOKENS = FORCED_EDGE_CLASS_NAME.split(' ');
const EDGE_MARKER = '[class~="forced-colors:outline-solid"]';

describe('shared field forced edge', () => {
    it.each([
        {
            name: 'DawCompactSelect',
            element: (
                <DawCompactSelect aria-label="Shape">
                    <option value="a">A</option>
                </DawCompactSelect>
            ),
        },
        { name: 'DawCompactTextarea', element: <DawCompactTextarea aria-label="Notes" /> },
        {
            name: 'DawSearchInput',
            element: <DawSearchInput aria-label="Search" value="" onChange={() => undefined} />,
        },
        { name: 'ui Input', element: <Input aria-label="Name" /> },
    ])('draws the forced edge on $name', ({ element }) => {
        const { container } = render(element);
        const edged = container.querySelector(EDGE_MARKER);

        expect(edged).not.toBeNull();
        expect(edged).toHaveClass(...FORCED_EDGE_TOKENS);
    });
});
