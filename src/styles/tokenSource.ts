import colorSchemes from './tokens/color-schemes.css?raw';
import darkSurfaces from './tokens/dark-surfaces.css?raw';
import theme from './tokens/theme.css?raw';

export const tokenSource = [theme, colorSchemes, darkSurfaces].join('\n');
