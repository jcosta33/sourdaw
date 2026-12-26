import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DesignTokenGallery } from '../DesignTokenGallery';

describe('DesignTokenGallery', () => {
    it('ignores multiline comment blocks and commented token declarations', () => {
        const fixture = `
/*
@theme {
    --commented-dark: #000000;
}
:root.light {
    --commented-light: #111111;
}
*/
@theme {
    --real-dark: #123456;
    /* --commented-declaration: #badbad; */
}
/*
:root.light {
    --another-commented-light: #222222;
}
*/
:root.light {
    --real-dark: #abcdef;
    --real-light-only: #fedcba;
    /* --another-commented-declaration: #badbad; */
}
`;
        render(<DesignTokenGallery tokenCss={fixture} />);
        const rows = within(screen.getByRole('list', { name: 'Design tokens' })).getAllByRole('listitem');
        expect(rows.map((row) => row.getAttribute('data-token-name'))).toEqual(['--real-dark', '--real-light-only']);
        expect(rows[0]?.querySelector('[data-theme-value="dark"]')?.textContent).toBe('#123456');
        expect(rows[0]?.querySelector('[data-theme-value="light"]')?.textContent).toBe('#abcdef');
        expect(rows[1]?.querySelector('[data-theme-value="dark"]')?.textContent).toBe('—');
        expect(rows[1]?.querySelector('[data-theme-value="light"]')?.textContent).toBe('#fedcba');
    });
});
