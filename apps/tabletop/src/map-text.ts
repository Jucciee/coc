import type { MapObject } from '@coc/shared';
import { clampRect } from './map-geometry.ts';

/** Match the SVG padding/baselines, preserving explicit line breaks. */
export function fitTextBox(object: MapObject, width: number, height: number, measureLine: (line: string, fontSize: number) => number): MapObject {
  if (object.type !== 'text') return object;
  const fontSize = object.fontSize ?? 20;
  const lines = object.text.split(/\r?\n/);
  const contentWidth = lines.reduce((maximum, line) => Math.max(maximum, measureLine(line, fontSize)), 0);
  return { ...object, ...clampRect({ ...object, width: Math.max(12, contentWidth + fontSize * .8), height: Math.max(12, fontSize * (lines.length * 1.2 + .8)) }, width, height) };
}
