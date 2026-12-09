import { generate, ident, parse, tokenize, tokenTypes, walk, type CssNode, type Declaration, type List, type StyleSheet, type Value } from 'css-tree';
import { documentFragmentId, embeddedImageUrl, svgFragmentReference } from './url-policy';

export type CssResourceKind = 'image' | 'font';
type Resolve = (url: string, kind: CssResourceKind) => string | undefined;
type CssOptions = {
  resolve?: Resolve;
  fragments?: ReadonlySet<string>;
  fonts?: Map<string, string>;
};

const groups = new Set(['media', 'supports', 'container']);
const urlFunctions = new Set(['image', 'image-set', '-webkit-image-set', 'src', 'url']);
const fontDescriptors = new Set(['font-family', 'src', 'font-weight', 'font-style', 'font-stretch', 'unicode-range',
  'font-display', 'ascent-override', 'descent-override', 'line-gap-override', 'size-adjust', 'font-feature-settings']);
const unsupportedPseudos = new Set(['backdrop', 'part', 'slotted', 'host', 'host-context']);
const blockedFunctions = new Set(['expression', 'paint', 'element', '-moz-element', 'attr']);
const decoded = (value: string) => ident.decode(value).toLowerCase();

function parseCss(text: string, context: string): CssNode | undefined {
  try { return parse(text, { parseCustomProperty: true, context }); } catch { return undefined; }
}

function hasRaw(node: CssNode): boolean {
  let raw = false;
  walk(node, (child) => { if (child.type === 'Raw') raw = true; });
  return raw;
}

function retainCandidates(children: List<CssNode>, accept: (node: CssNode) => boolean): boolean {
  const retained: CssNode[] = [];
  let candidate: CssNode[] = [];
  for (const node of [...children, undefined]) {
    if (node && (node.type !== 'Operator' || node.value !== ',')) {
      candidate.push(node);
      continue;
    }
    if (candidate.length && candidate.every(accept)) {
      if (retained.length) retained.push({ type: 'Operator', value: ',' });
      retained.push(...candidate);
    }
    candidate = [];
  }
  children.fromArray(retained);
  return retained.length > 0;
}

function checkValue(node: CssNode, kind: CssResourceKind, resolve: Resolve, inSource = false): boolean {
  if (node.type === 'Raw') return false;
  if (node.type === 'Url' || (inSource && node.type === 'String')) {
    const replacement = resolve(node.value, kind);
    if (!replacement) return false;
    node.value = replacement;
  }
  if (node.type === 'Function') {
    const name = decoded(node.name);
    if (!/^-?[a-z][a-z\d-]*$/.test(name)) return false;
    if (blockedFunctions.has(name) || ((inSource || kind === 'font') && (name === 'var' || name === 'env'))) return false;
    if (kind === 'font' && !['url', 'src', 'format', 'tech', 'local'].includes(name)) return false;
    node.name = name;
    const urls = urlFunctions.has(name);
    if (name === 'image-set' || name === '-webkit-image-set') {
      return retainCandidates(node.children, (child) => checkValue(child, kind, resolve, true));
    }
    if ((name === 'url' || name === 'src') &&
        !(node.children.size === 1 && node.children.first?.type === 'String')) return false;
    return node.children.toArray().every((child) => {
      if (child.type === 'String' && !urls && !['format', 'tech', 'local', 'type', 'counter', 'counters'].includes(name)) return false;
      return checkValue(child, kind, resolve, urls || (inSource && child.type !== 'String'));
    });
  }
  if (node.type === 'Value' || node.type === 'Parentheses' || node.type === 'Brackets') {
    return node.children.toArray().every((child) => checkValue(child, kind, resolve, inSource));
  }
  return true;
}

function parseSheet(text: string): StyleSheet | undefined {
  let normalized = '';
  let offset = 0;
  // css-tree chooses the at-rule grammar from the token's spelling.
  tokenize(text, (type, start, end) => {
    if (type !== tokenTypes.AtKeyword) return;
    const original = text.slice(start + 1, end);
    const name = decoded(original);
    if (name !== original && (groups.has(name) || name === 'import' || name === 'font-face')) {
      normalized += text.slice(offset, start) + '@' + name + ' ';
      offset = end;
    }
  });
  const root = parseCss(normalized + text.slice(offset), 'stylesheet');
  return root?.type === 'StyleSheet' ? root : undefined;
}

export function authorCssResources(text: string, inline = false): { url: string; kind: CssResourceKind }[] {
  const ast = inline ? parseCss(text, 'declarationList') : parseSheet(text);
  if (!ast) return [];
  const resources: { url: string; kind: CssResourceKind }[] = [];
  walk(ast, {
    visit: 'Declaration',
    enter(node) {
      const kind = this.atrule && decoded(this.atrule.name) === 'font-face' && decoded(node.property) === 'src'
        ? 'font' : 'image';
      const pending: typeof resources = [];
      if (checkValue(node.value, kind, (url) => { pending.push({ url, kind }); return url; })) resources.push(...pending);
    },
  });
  return resources;
}

export function authorCssImports(text: string): { url: string; media?: string }[] {
  return (parseSheet(text)?.children.toArray() ?? []).flatMap((rule) => {
    if (rule.type !== 'Atrule' || decoded(rule.name) !== 'import') return [];
    if (rule.block || rule.prelude?.type !== 'AtrulePrelude' || hasRaw(rule.prelude)) return [];
    const [source, media, extra] = rule.prelude.children.toArray();
    if (!source || (source.type !== 'Url' && source.type !== 'String') || extra ||
        (media && media.type !== 'MediaQueryList')) return [];
    const condition = media && safeMediaQuery(generate(media));
    if (media && !condition) return [];
    return [{ url: source.value, media: condition }];
  });
}

export function safeMediaQuery(text: string): string | undefined {
  const query = parseCss(text, 'mediaQueryList');
  if (query?.type !== 'MediaQueryList' || hasRaw(query)) return undefined;
  let safe = true;
  walk(query, (node) => {
    if (node.type === 'Url' || (node.type === 'Function' && urlFunctions.has(decoded(node.name)))) safe = false;
  });
  return safe ? generate(query) : undefined;
}

function familyName(value: CssNode): string | undefined {
  if (value.type !== 'Value' || !value.children.size) return undefined;
  const tokens = value.children.toArray();
  if (tokens.length === 1 && tokens[0].type === 'String') return tokens[0].value.toLowerCase();
  return tokens.every((token) => token.type === 'Identifier')
    ? tokens.map((token) => decoded(token.name)).join(' ') : undefined;
}

function rewriteFonts(value: Value, fonts: Map<string, string>): void {
  const tokens = value.children.toArray();
  const rewrite: CssNode[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'String') {
      const alias = fonts.get(token.value.toLowerCase());
      rewrite.push(alias ? { type: 'String', value: alias } : token);
      continue;
    }
    if (token.type === 'Identifier') {
      let candidate = '';
      let match: { end: number; alias: string } | undefined;
      for (let j = i; j < tokens.length; j++) {
        const next = tokens[j];
        if (next.type !== 'Identifier') break;
        candidate += (candidate ? ' ' : '') + decoded(next.name);
        const mapped = fonts.get(candidate);
        if (mapped) match = { end: j, alias: mapped };
      }
      if (match) {
        rewrite.push({ type: 'String', value: match.alias });
        i = match.end;
        continue;
      }
    }
    rewrite.push(token);
  }
  value.children.fromArray(rewrite);
}

function selectorAllowed(node: CssNode): boolean {
  if (node.type !== 'Selector' || node.children.first?.type === 'Combinator') return false;
  let allowed = !hasRaw(node);
  walk(node, (child) => {
    if (child.type === 'NestingSelector') allowed = false;
    if (child.type === 'PseudoElementSelector' || child.type === 'PseudoClassSelector') {
      const name = decoded(child.name);
      if (unsupportedPseudos.has(name) || name.startsWith('view-transition')) allowed = false;
    }
  });
  return allowed;
}

function checkDeclarations(children: CssNode[], resolve: Resolve, fonts?: Map<string, string>, face = false): Declaration[] {
  return children.filter((rule): rule is Declaration => {
    if (rule.type !== 'Declaration' || rule.value.type !== 'Value') return false;
    const property = decoded(rule.property);
    if (!/^(?:--[\w-]+|-?[a-z][a-z\d-]*)$/.test(property)) return false;
    if (face && !fontDescriptors.has(property)) return false;
    if (property === '-moz-binding' || property === 'behavior' || /^(?:view-transition|scroll-timeline|view-timeline)/.test(property)) return false;
    if (property === 'position' && !/^(?:static|relative|absolute|sticky)$/i.test(generate(rule.value))) return false;
    if (face && property === 'src') {
      if (!retainCandidates(rule.value.children, (child) => checkValue(child, 'font', resolve))) return false;
    } else if (!checkValue(rule.value, 'image', resolve)) return false;
    if (!property.startsWith('--')) rule.property = property;
    if (!face && fonts && (property === 'font' || property === 'font-family')) rewriteFonts(rule.value, fonts);
    return true;
  });
}

function resourcePolicy(settings: CssOptions): Resolve {
  return (value, kind) => {
    if (kind === 'image') {
      const fragment = svgFragmentReference(value);
      if (fragment) return settings.fragments?.has(documentFragmentId(fragment)) ? fragment : undefined;
      const inline = embeddedImageUrl(value);
      if (inline) return inline;
    }
    return settings.resolve?.(value, kind);
  };
}

function cleanRules(children: CssNode[], resolve: Resolve, settings: CssOptions): CssNode[] {
  const rules: CssNode[] = [];
  for (const rule of children) {
    if (rule.type === 'Rule' && rule.prelude.type === 'SelectorList') {
      rule.prelude.children = rule.prelude.children.filter(selectorAllowed);
      rule.block.children.fromArray(checkDeclarations(rule.block.children.toArray(), resolve, settings.fonts));
      if (rule.prelude.children.size && rule.block.children.size) rules.push(rule);
      continue;
    }
    if (rule.type !== 'Atrule' || !rule.block) continue;
    const name = decoded(rule.name);
    rule.name = name;
    if (groups.has(name) && rule.prelude && !hasRaw(rule.prelude)) {
      let unsafe = false;
      walk(rule.prelude, (node) => {
        if (node.type === 'Url' || (node.type === 'Function' && urlFunctions.has(decoded(node.name)))) unsafe = true;
      });
      if (unsafe) continue;
      rule.block.children.fromArray(cleanRules(rule.block.children.toArray(), resolve, settings));
      if (rule.block.children.size) rules.push(rule);
    } else if (name === 'font-face' && settings.fonts) {
      const declarations = checkDeclarations(rule.block.children.toArray(), resolve, settings.fonts, true);
      const family = declarations.find((declaration) => declaration.property === 'font-family');
      const original = family && familyName(family.value);
      const alias = original && settings.fonts.get(original);
      if (!family || !alias || !declarations.some((declaration) => declaration.property === 'src')) continue;
      if (family.value.type !== 'Value') continue;
      family.value.children.fromArray([{ type: 'String', value: alias }]);
      rule.block.children.fromArray(declarations);
      rules.push(rule);
    }
  }
  return rules;
}

export function registerAuthorFonts(text: string, fonts: Map<string, string>, prefix: string): void {
  const tree = parseSheet(text);
  if (!tree) return;
  walk(tree, {
    visit: 'Atrule',
    enter(rule) {
      if (decoded(rule.name) !== 'font-face' || !rule.block) return;
      const family = rule.block.children.toArray().find((node) => node.type === 'Declaration' && decoded(node.property) === 'font-family');
      const name = family?.type === 'Declaration' && familyName(family.value);
      if (name && !fonts.has(name)) fonts.set(name, prefix + '-' + (fonts.size + 1));
    },
  });
}

// CSS is also serialized into EPUB markup. CSS escapes preserve string values.
const serializeCss = (node: CssNode) => generate(node).replace(/<(?=\/style\b)/gi, '\\3c ');

export function sanitizeBookCss(text: unknown, settings: CssOptions = {}): string {
  if (typeof text !== 'string') return '';
  const ast = parseSheet(text);
  if (!ast) return '';
  ast.children.fromArray(cleanRules(ast.children.toArray(), resourcePolicy(settings), settings));
  return serializeCss(ast);
}

export function sanitizeBookDeclarations(text: string, settings: CssOptions = {}): string {
  const ast = parseCss(text, 'declarationList');
  if (ast?.type !== 'DeclarationList') return '';
  ast.children.fromArray(checkDeclarations(ast.children.toArray(), resourcePolicy(settings), settings.fonts));
  return serializeCss(ast);
}

/** Prefix already sanitized selectors with a generated chapter marker. */
export function scopeBookCss(sanitized: string, chapter: string): string {
  if (!/^[a-z0-9-]+$/.test(chapter)) return '';
  const ast = parseSheet(sanitized);
  if (!ast) return '';
  const prefix = ':where([data-epub-style="' + chapter + '"])';
  function scopeRules(nodes: CssNode[]): CssNode[] {
    return nodes.filter((node) => {
      if (node.type === 'Atrule' && node.block) {
        if (node.name === 'font-face') return true;
        if (!groups.has(node.name)) return false;
        node.block.children.fromArray(scopeRules(node.block.children.toArray()));
        return node.block.children.size > 0;
      }
      if (node.type !== 'Rule' || node.prelude.type !== 'SelectorList') return false;
      const selectors: string[] = [];
      for (const selector of node.prelude.children) {
        if (selector.type !== 'Selector' || !selectorAllowed(selector)) continue;
        const tokens = selector.children.toArray();
        const isRoot = (token?: CssNode) => (token?.type === 'TypeSelector' && /^(?:html|body)$/i.test(ident.decode(token.name))) ||
          (token?.type === 'PseudoClassSelector' && decoded(token.name) === 'root');
        if (isRoot(tokens[0])) {
          tokens.shift();
          while (tokens[0]?.type === 'Combinator' && [' ', '>'].includes(tokens[0].name) && isRoot(tokens[1])) tokens.splice(0, 2);
          const combinator = tokens.find((token) => token.type === 'Combinator');
          if (combinator?.type === 'Combinator' && ![' ', '>'].includes(combinator.name)) continue;
          selectors.push(prefix + tokens.map((token) => generate(token)).join(''));
        } else {
          selectors.push(prefix + ' ' + generate(selector));
        }
      }
      const scoped = parseCss(selectors.join(','), 'selectorList');
      if (scoped?.type !== 'SelectorList' || !scoped.children.size || hasRaw(scoped)) return false;
      node.prelude = scoped;
      return true;
    });
  }
  ast.children.fromArray(scopeRules(ast.children.toArray()));
  return serializeCss(ast);
}
