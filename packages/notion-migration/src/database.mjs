// SPDX-License-Identifier: Apache-2.0
import { generateNKeysBetween } from 'fractional-indexing';
import { createDatabaseConverter } from './database-engine.mjs';
export const {
  stableId,
  convertExistingView,
  convertDatabase,
  convertTypedField,
  dateRangeProperties,
} = createDatabaseConverter(generateNKeysBetween);
