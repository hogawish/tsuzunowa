import { parseNotionSourceUrl } from '@colanode/core';

import type { ArchiveFile } from './archive';
import { isExportAttachment } from './split-export';
import {
  localPath,
  notionId,
  stem,
} from '../../packages/ui/src/lib/notion-import-html';

/** Identity is an official Notion URL or a real document in this source's
 * archive namespace. Arbitrary external UUID URLs and guessed paths are not IDs. */
export function resolveNotionRowId(
  value: string,
  source?: string,
  archive?: ReadonlyMap<string, ArchiveFile>,
  sourceKey?: (path: string) => string | undefined
) {
  const target = value.match(/\(([^()\n]+)\)\s*$/)?.[1];
  if (!target) return;
  const official = parseNotionSourceUrl(target);
  if (official) return official.id;
  if (
    !source ||
    !archive ||
    !sourceKey ||
    /^[a-z][a-z\d+.-]*:|^\/\//i.test(target)
  )
    return;
  const path = localPath(source, target);
  if (
    !path ||
    !archive.has(path) ||
    sourceKey(path) !== sourceKey(source) ||
    !/\.(html?|md)$/i.test(path) ||
    isExportAttachment(path)
  )
    return;
  return notionId(stem(path));
}
