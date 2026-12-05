import type { Footprint, FootprintId } from '../src/config/footprints.generated';

export const DEFAULT_EXTRACT: string;
export const GENERATED: string;
export const FOOTPRINT_IDS: FootprintId[];
export function parseExtract(text: string): Record<FootprintId, Omit<Footprint, 'source'> & { line: number }>;
export function loadExtract(path?: string): ReturnType<typeof parseExtract> | undefined;
export function renderModule(fp: ReturnType<typeof parseExtract>): string;
