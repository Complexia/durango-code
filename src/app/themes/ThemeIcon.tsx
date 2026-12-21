import React, { useEffect, useMemo, useState } from 'react';
import { iconNames } from 'virtual:durango-lucide-names';
import type { LucideCatalog } from 'virtual:durango-lucide-data';

/**
 * An icon a theme names: a Lucide icon by name (loaded from a single lazy
 * geometry chunk) or the theme's own inline SVG, rebuilt from an allowlist of
 * shapes and geometry attributes (no scripts, links, styles, foreign content
 * or url()).
 */

const KNOWN_ICONS = new Set<string>(iconNames);
export const isKnownIcon = (name: string | undefined) => Boolean(name && KNOWN_ICONS.has(name));

let cachedCatalog: LucideCatalog | null = null;
let catalogPromise: Promise<LucideCatalog> | null = null;

const loadLucideCatalog = (): Promise<LucideCatalog> => {
  if (cachedCatalog) return Promise.resolve(cachedCatalog);
  if (!catalogPromise) {
    catalogPromise = import('virtual:durango-lucide-data')
      .then((mod) => {
        cachedCatalog = mod.lucideCatalog;
        return mod.lucideCatalog;
      })
      .catch((error) => {
        catalogPromise = null;
        throw error;
      });
  }
  return catalogPromise;
};

const LucideThemeIcon: React.FC<{ name: string; size: number; className?: string }> = ({ name, size, className }) => {
  const [catalog, setCatalog] = useState<LucideCatalog | null>(() => cachedCatalog);

  useEffect(() => {
    if (catalog) return undefined;
    let cancelled = false;
    void loadLucideCatalog()
      .then((loaded) => {
        if (!cancelled) setCatalog(loaded);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [catalog]);

  if (!catalog) return null;
  const canonical = Object.hasOwn(catalog.aliases, name) ? catalog.aliases[name] : name;
  const nodes = Object.hasOwn(catalog.icons, canonical) ? catalog.icons[canonical] : undefined;
  if (!nodes) return null;

  return React.createElement(
    'svg',
    {
      xmlns: 'http://www.w3.org/2000/svg',
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: `lucide lucide-${canonical} theme-control-icon${className ? ` ${className}` : ''}`,
      'aria-hidden': true,
    },
    ...nodes.map(([tag, attrs], index) => React.createElement(tag, { key: index, ...attrs }))
  );
};

const SHAPES = new Set(['svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon']);
const ATTRIBUTES: Record<string, string> = {
  d: 'd',
  cx: 'cx',
  cy: 'cy',
  r: 'r',
  rx: 'rx',
  ry: 'ry',
  x: 'x',
  y: 'y',
  x1: 'x1',
  y1: 'y1',
  x2: 'x2',
  y2: 'y2',
  width: 'width',
  height: 'height',
  points: 'points',
  viewbox: 'viewBox',
  fill: 'fill',
  stroke: 'stroke',
  'stroke-width': 'strokeWidth',
  'stroke-linecap': 'strokeLinecap',
  'stroke-linejoin': 'strokeLinejoin',
  'stroke-dasharray': 'strokeDasharray',
  'fill-rule': 'fillRule',
  'clip-rule': 'clipRule',
  opacity: 'opacity',
  'fill-opacity': 'fillOpacity',
  'stroke-opacity': 'strokeOpacity',
  transform: 'transform',
};
const SAFE_VALUE = /^[#a-zA-Z0-9\s.,%()+-]*$/;

type SvgNode = { tag: string; props: Record<string, string>; children: SvgNode[] };

const parseSvg = (markup: string): SvgNode | null => {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== 'svg' || doc.getElementsByTagName('parsererror').length) return null;
  let count = 0;
  const walk = (element: Element, depth: number): SvgNode | null => {
    const tag = element.nodeName.toLowerCase();
    if (!SHAPES.has(tag) || depth > 8 || ++count > 400) return null;
    const props: Record<string, string> = {};
    for (const attribute of Array.from(element.attributes)) {
      const key = ATTRIBUTES[attribute.name.toLowerCase()];
      const value = attribute.value;
      if (!key || value.length > 4000 || !SAFE_VALUE.test(value) || /url\s*\(/i.test(value)) continue;
      props[key] = value;
    }
    const children = Array.from(element.children)
      .map((child) => walk(child, depth + 1))
      .filter((child): child is SvgNode => Boolean(child));
    return { tag, props, children };
  };
  return walk(root, 0);
};

const renderSvg = (node: SvgNode, key?: number): React.ReactElement =>
  React.createElement(node.tag, { key, ...node.props }, ...node.children.map((child, index) => renderSvg(child, index)));

export const ThemeIcon: React.FC<{ icon?: string; svg?: string; size?: number; className?: string }> = ({ icon, svg, size = 15, className }) => {
  const parsed = useMemo(() => (svg ? parseSvg(svg) : null), [svg]);
  if (parsed) {
    const { width: _width, height: _height, ...rootProps } = parsed.props;
    return React.createElement(
      'svg',
      {
        xmlns: 'http://www.w3.org/2000/svg',
        viewBox: rootProps.viewBox ?? '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        ...rootProps,
        width: size,
        height: size,
        className: `theme-control-icon${className ? ` ${className}` : ''}`,
        'aria-hidden': true,
      },
      ...parsed.children.map((child, index) => renderSvg(child, index))
    );
  }
  if (icon && isKnownIcon(icon)) {
    return <LucideThemeIcon name={icon} size={size} className={className} />;
  }
  return null;
};
