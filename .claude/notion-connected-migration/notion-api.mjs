// SPDX-License-Identifier: Apache-2.0
import { createNotionApi as shared } from '../../packages/notion-migration/src/notion-api.mjs';
/** @returns {any} Legacy script adapter: callers validate their own response shapes. */
export function createNotionApi(token, options) {
  return shared(token, options);
}
