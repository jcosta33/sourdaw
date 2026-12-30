import colorSchemes from './tokens/color-schemes.css?raw';
import darkSurfaces from './tokens/dark-surfaces.css?raw';
import themeMappings from './tokens/theme-mappings.css?raw';
import theme from './tokens/theme.css?raw';

export const tokenSource = [theme, themeMappings, colorSchemes, darkSurfaces].join('\n');
