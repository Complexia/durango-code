// Pure coordinate conversion and geometry helpers for native Computer Use.
// Translates between captured image pixels (which may be Retina-scaled,
// downscaled by maxEdge, or cropped to a region) and macOS global logical
// screen points (which can have negative x/y on secondary displays).

export const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

export const clamp = (value, min, max) => {
  if (!isFiniteNumber(value)) return min;
  if (min > max) return min;
  return Math.min(max, Math.max(min, value));
};

/**
 * Normalizes a rectangle from `{ x, y, width, height }` or `[x, y, width, height]`.
 * Returns null if any coordinate is missing or non-finite, or width/height is negative.
 */
export const normalizeBounds = (input) => {
  if (!input) return null;
  if (Array.isArray(input)) {
    if (input.length !== 4 || !input.every(isFiniteNumber)) return null;
    const [x, y, width, height] = input;
    if (width < 0 || height < 0) return null;
    return { x, y, width, height };
  }
  if (typeof input === 'object') {
    const { x, y, width, height } = input;
    if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) return null;
    if (width < 0 || height < 0) return null;
    return { x, y, width, height };
  }
  return null;
};

export const isValidBounds = (bounds) => {
  const norm = normalizeBounds(bounds);
  return norm !== null && norm.width > 0 && norm.height > 0;
};

const extractCaptureMeta = (meta) => {
  if (!meta || typeof meta !== 'object') return null;
  const imageWidth = isFiniteNumber(meta.imageWidth) ? meta.imageWidth : meta.width;
  const imageHeight = isFiniteNumber(meta.imageHeight) ? meta.imageHeight : meta.height;
  const logicalBounds = normalizeBounds(meta.logicalBounds ?? meta.bounds ?? meta.region);
  if (!isFiniteNumber(imageWidth) || !isFiniteNumber(imageHeight) || imageWidth <= 0 || imageHeight <= 0) {
    return null;
  }
  if (!logicalBounds || logicalBounds.width <= 0 || logicalBounds.height <= 0) {
    return null;
  }
  return { imageWidth, imageHeight, logicalBounds };
};

/**
 * Converts a point in captured image pixels `(ix, iy)` to global logical
 * screen points `(sx, sy)`. Supports Retina scaling, downscaled captures,
 * cropped regions, and multi-monitor negative coordinates.
 */
export const imageToLogicalPoint = (point, captureMeta, { clampToBounds = true, round = false } = {}) => {
  if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) return null;
  const meta = extractCaptureMeta(captureMeta);
  if (!meta) return null;
  const { imageWidth, imageHeight, logicalBounds } = meta;
  const ix = clampToBounds ? clamp(point.x, 0, imageWidth) : point.x;
  const iy = clampToBounds ? clamp(point.y, 0, imageHeight) : point.y;
  const sx = logicalBounds.x + (ix / imageWidth) * logicalBounds.width;
  const sy = logicalBounds.y + (iy / imageHeight) * logicalBounds.height;
  return round ? { x: Math.round(sx), y: Math.round(sy) } : { x: sx, y: sy };
};

/**
 * Converts a global logical screen point `(sx, sy)` to captured image pixels `(ix, iy)`.
 */
export const logicalToImagePoint = (point, captureMeta, { clampToImage = false, round = false } = {}) => {
  if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) return null;
  const meta = extractCaptureMeta(captureMeta);
  if (!meta) return null;
  const { imageWidth, imageHeight, logicalBounds } = meta;
  let ix = ((point.x - logicalBounds.x) / logicalBounds.width) * imageWidth;
  let iy = ((point.y - logicalBounds.y) / logicalBounds.height) * imageHeight;
  if (clampToImage) {
    ix = clamp(ix, 0, imageWidth);
    iy = clamp(iy, 0, imageHeight);
  }
  return round ? { x: Math.round(ix), y: Math.round(iy) } : { x: ix, y: iy };
};

/**
 * Converts a global logical rectangle (e.g. an AX element frame) into image
 * pixels, clipped to `[0, imageWidth] x [0, imageHeight]`. Returns null if
 * completely outside the captured image or empty after clipping.
 */
export const logicalRectToImageRect = (rect, captureMeta) => {
  const norm = normalizeBounds(rect);
  const meta = extractCaptureMeta(captureMeta);
  if (!norm || !meta) return null;
  const { imageWidth, imageHeight, logicalBounds } = meta;
  const scaleX = imageWidth / logicalBounds.width;
  const scaleY = imageHeight / logicalBounds.height;
  const left = (norm.x - logicalBounds.x) * scaleX;
  const top = (norm.y - logicalBounds.y) * scaleY;
  const right = left + norm.width * scaleX;
  const bottom = top + norm.height * scaleY;
  const x0 = clamp(left, 0, imageWidth);
  const y0 = clamp(top, 0, imageHeight);
  const x1 = clamp(right, 0, imageWidth);
  const y1 = clamp(bottom, 0, imageHeight);
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  return {
    x: Math.round(x0),
    y: Math.round(y0),
    width: Math.round(x1 - x0),
    height: Math.round(y1 - y0),
  };
};

/**
 * Converts an image-pixel rectangle to global logical screen coordinates.
 */
export const imageRectToLogicalRect = (rect, captureMeta) => {
  const norm = normalizeBounds(rect);
  const meta = extractCaptureMeta(captureMeta);
  if (!norm || !meta) return null;
  const { imageWidth, imageHeight, logicalBounds } = meta;
  const scaleX = logicalBounds.width / imageWidth;
  const scaleY = logicalBounds.height / imageHeight;
  return {
    x: logicalBounds.x + norm.x * scaleX,
    y: logicalBounds.y + norm.y * scaleY,
    width: norm.width * scaleX,
    height: norm.height * scaleY,
  };
};

/** Converts window-relative logical coordinates to global logical screen points. */
export const windowRelativeToLogical = (point, windowBounds) => {
  if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) return null;
  const bounds = normalizeBounds(windowBounds);
  if (!bounds) return null;
  return {
    x: bounds.x + point.x,
    y: bounds.y + point.y,
  };
};

/** Converts global logical screen points to window-relative logical coordinates. */
export const logicalToWindowRelative = (point, windowBounds) => {
  if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) return null;
  const bounds = normalizeBounds(windowBounds);
  if (!bounds) return null;
  return {
    x: point.x - bounds.x,
    y: point.y - bounds.y,
  };
};

/** Clamps a point inside `bounds` (optionally inset from right/bottom edges). */
export const clampPointToBounds = (point, bounds, { inset = 0 } = {}) => {
  if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) return null;
  const norm = normalizeBounds(bounds);
  if (!norm) return null;
  const maxX = norm.x + Math.max(0, norm.width - inset);
  const maxY = norm.y + Math.max(0, norm.height - inset);
  return {
    x: clamp(point.x, norm.x, maxX),
    y: clamp(point.y, norm.y, maxY),
  };
};

/** Returns the center point `{ x, y }` of a rectangle, or null if invalid. */
export const rectCenter = (rect, { round = false } = {}) => {
  const norm = normalizeBounds(rect);
  if (!norm || norm.width <= 0 || norm.height <= 0) return null;
  const x = norm.x + norm.width / 2;
  const y = norm.y + norm.height / 2;
  return round ? { x: Math.round(x), y: Math.round(y) } : { x, y };
};

export const pointInBounds = (point, bounds) => {
  if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) return false;
  const norm = normalizeBounds(bounds);
  if (!norm || norm.width <= 0 || norm.height <= 0) return false;
  return (
    point.x >= norm.x &&
    point.x <= norm.x + norm.width &&
    point.y >= norm.y &&
    point.y <= norm.y + norm.height
  );
};

export const intersectBounds = (a, b) => {
  const na = normalizeBounds(a);
  const nb = normalizeBounds(b);
  if (!na || !nb) return null;
  const x0 = Math.max(na.x, nb.x);
  const y0 = Math.max(na.y, nb.y);
  const x1 = Math.min(na.x + na.width, nb.x + nb.width);
  const y1 = Math.min(na.y + na.height, nb.y + nb.height);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
};

export const unionBounds = (list) => {
  if (!Array.isArray(list) || list.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (const item of list) {
    const norm = normalizeBounds(item);
    if (!norm || norm.width <= 0 || norm.height <= 0) continue;
    minX = Math.min(minX, norm.x);
    minY = Math.min(minY, norm.y);
    maxX = Math.max(maxX, norm.x + norm.width);
    maxY = Math.max(maxY, norm.y + norm.height);
    count += 1;
  }
  if (count === 0) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
};

/**
 * Resolves a coordinate target `{ x, y, coordSpace? }` into a global logical
 * screen point `{ x, y }`.
 * - `coordSpace: 'image'`: maps from captured image pixels using `captureMeta`.
 * - `coordSpace: 'window'`: maps from window-relative logical coords using `windowBounds`.
 * - `coordSpace: 'logical'`: uses `(x, y)` directly as global logical points.
 * When `coordSpace` is omitted, uses `'image'` if `defaultCoordSpace === 'image'`
 * and `captureMeta` is available, `'window'` if `defaultCoordSpace === 'window'`
 * and `windowBounds ?? captureMeta?.logicalBounds` is available, otherwise `'logical'`.
 */
export const resolveTargetPoint = (
  target,
  { captureMeta = null, windowBounds = null, defaultCoordSpace = 'logical', clampToCapture = false } = {}
) => {
  if (!target || typeof target !== 'object' || !isFiniteNumber(target.x) || !isFiniteNumber(target.y)) {
    return null;
  }
  const rawSpace = target.coordSpace === 'screen' ? 'logical' : target.coordSpace;
  const resolvedWindowBounds = normalizeBounds(windowBounds ?? captureMeta?.logicalBounds);
  const space =
    rawSpace === 'image' || rawSpace === 'logical' || rawSpace === 'window'
      ? rawSpace
      : defaultCoordSpace === 'image' && extractCaptureMeta(captureMeta)
        ? 'image'
        : defaultCoordSpace === 'window' && resolvedWindowBounds
          ? 'window'
          : 'logical';

  if (space === 'image') {
    const converted = imageToLogicalPoint(target, captureMeta, { clampToBounds: clampToCapture });
    if (!converted) return null;
    return { ...converted, coordSpace: 'image' };
  }
  if (space === 'window') {
    const converted = windowRelativeToLogical(target, resolvedWindowBounds);
    if (!converted) return null;
    return { ...converted, coordSpace: 'window' };
  }
  return { x: target.x, y: target.y, coordSpace: 'logical' };
};
