// SPDX-License-Identifier: Apache-2.0
import { generateNKeysBetween } from 'fractional-indexing';
import { createDatabaseConverter } from '../../packages/notion-migration/src/database-engine.mjs';
export const {
  stableId,
  convertExistingView,
  convertDatabase,
  convertTypedField,
  dateRangeProperties,
} = createDatabaseConverter(generateNKeysBetween);
