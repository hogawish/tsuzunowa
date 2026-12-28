import { formatBytes } from '@colanode/core';

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const TEXT_SIZES = [
  16 * MB,
  32 * MB,
  64 * MB,
  128 * MB,
  256 * MB,
  512 * MB,
  GB,
  2 * GB,
];

export const FILE_SIZES = [
  100 * MB,
  500 * MB,
  GB,
  2 * GB,
  5 * GB,
  10 * GB,
  20 * GB,
  50 * GB,
  100 * GB,
];

export const formatStorage = (bytes: number) =>
  formatBytes(Math.round(bytes), 1);

/** The sizes to pick from, up to a maximum, with the ones already in use. */
export const listSizes = (
  sizes: number[],
  max: number | null,
  ...used: (number | null | undefined)[]
) =>
  [...new Set([...sizes, max, ...used].filter((size) => !!size) as number[])]
    .filter((size) => max === null || size <= max)
    .sort((a, b) => a - b);
