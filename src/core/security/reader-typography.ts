import { lexer, parse } from 'css-tree';
import { DEFAULT_SETTINGS, type UserSettings } from '../../types/book';

const limits = {
  fontSize: [12, 36], lineHeight: [1.2, 2.6], paragraphSpacing: [0.4, 2.5],
  letterSpacing: [-0.5, 2.5], wordSpacing: [-2, 12], textIndent: [0, 8],
  maxContentWidth: [320, 2200], contentMargin: [0, 120],
} as const;

type NumericKey = keyof typeof limits;
type Typography = Pick<UserSettings, NumericKey | 'fontFamily' | 'textAlign'>;
const alignments = new Set(['left', 'center', 'right', 'justify']);

export function finiteReaderValue(value: unknown, min: number, max: number, fallback?: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function fontFamily(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 256 || value.includes('/*') || /[;{}<>\\\r\n]/.test(value)) return undefined;
  try {
    const parsed = parse(value, { context: 'value' });
    if (parsed.type !== 'Value' || parsed.children.some((node) =>
      node.type !== 'Identifier' && node.type !== 'String' && !(node.type === 'Operator' && node.value === ','))) return undefined;
    return lexer.matchProperty('font-family', parsed).matched ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Undefined overrides retain the next lower preference tier. */
export function normalizeReaderTypography<T extends Partial<Typography>>(settings: T, useDefaults = false): T {
  const result: Partial<Typography> = { ...settings };
  for (const key of Object.keys(limits) as NumericKey[]) {
    if (!(key in settings) && !useDefaults) continue;
    const [min, max] = limits[key];
    result[key] = finiteReaderValue(settings[key], min, max, useDefaults ? DEFAULT_SETTINGS[key] : undefined);
  }
  if ('fontFamily' in settings || useDefaults) {
    result.fontFamily = fontFamily(settings.fontFamily) ?? (useDefaults ? DEFAULT_SETTINGS.fontFamily : undefined);
  }
  if ('textAlign' in settings || useDefaults) {
    result.textAlign = alignments.has(settings.textAlign ?? '') ? settings.textAlign :
      useDefaults ? DEFAULT_SETTINGS.textAlign : undefined;
  }
  return result as T;
}
