import { getNodeModel, type NotionRepairFollowupInput } from '@colanode/core';
import type { SelectNode } from '@colanode/server/data/schema';
import type { Event } from '@colanode/server/types/events';

import {
  persistRepairAttributes,
  readRepairBody,
  readRepairNode,
  repairUnavailable,
  type RepairContext,
  type RepairPreview,
} from './notion-repair-context';

type Candidate = Extract<NotionRepairFollowupInput, { kind: 'inline-views' }>;
type Selected = Candidate['views'][number];

/**
 * Marks views that exist only to draw a block on a page.
 *
 * The planner writes the mark when it makes such a view; the views imported
 * before it existed carry none, and the database they read offers every one
 * of them as a tab. This repair adds the mark to views already in place.
 *
 * It never takes the caller's word for which views those are. For each one
 * the server reads the page's own body and requires the named block to be
 * the block that shows this view, and requires the view to hang under the
 * database that block embeds. A view the caller did not create is left
 * alone: a tab somebody made for themselves is not an import's leftover,
 * even when a page happens to embed it.
 */
export async function previewInlineViewRepair(
  ctx: RepairContext,
  candidate: Candidate
): Promise<RepairPreview> {
  const bodies = new Map<string, Awaited<ReturnType<typeof readRepairBody>>>();
  const marked: { row: SelectNode; attributes: Record<string, unknown> }[] = [];
  const refused: { viewId: string; reason: string }[] = [];
  const version: [string, string][] = [];
  let already = 0;

  for (const selected of candidate.views) {
    if (!bodies.has(selected.pageId))
      bodies.set(selected.pageId, await readRepairBody(ctx, selected.pageId));
    const refuse = (reason: string) =>
      refused.push({ viewId: selected.viewId, reason });

    const block = bodies.get(selected.pageId)!.content.blocks[selected.blockId];
    const attrs = block?.attrs as Record<string, unknown> | undefined;
    if (
      !attrs ||
      attrs.sourceViewId !== selected.viewId ||
      attrs.sourceDatabaseId !== selected.databaseId
    ) {
      refuse('block-does-not-show-view');
      continue;
    }

    const view = await readRepairNode(ctx, selected.viewId);
    if (view.node.type !== 'database_view') {
      refuse('not-a-view');
      continue;
    }
    if (view.node.parentId !== selected.databaseId) {
      refuse('view-outside-database');
      continue;
    }
    // The import created these views. A view somebody else made is theirs,
    // and stays a tab of the database however it is embedded.
    //
    // A repair run under a different account than the import refuses every
    // view for this reason alone. That is the one way this repair can do
    // nothing at all while looking like it ran, so the count below names
    // it on its own and the batch stops rather than reporting a quiet zero.
    if (view.row.created_by !== ctx.user.id) {
      refuse('made-by-somebody-else');
      continue;
    }
    if (view.node.inline) {
      already++;
      continue;
    }
    const model = getNodeModel(view.node.type);
    const next = { ...view.node, inline: true };
    if (
      !model.canUpdateAttributes({
        user: ctx.user,
        tree: view.nodes,
        node: view.node,
        attributes: next,
      })
    )
      throw repairUnavailable();

    version.push([view.row.id, view.row.revision]);
    marked.push({ row: view.row, attributes: next });
  }

  const refusedByReason: Record<string, number> = {};
  for (const { reason } of refused)
    refusedByReason[reason] = (refusedByReason[reason] ?? 0) + 1;
  const madeBySomebodyElse = refusedByReason['made-by-somebody-else'] ?? 0;
  const details = {
    pages: bodies.size,
    selected: candidate.views.length,
    toMark: marked.length,
    alreadyMarked: already,
    refused: refused.length,
    ...(refused.length && {
      refusedByReason,
      // Enough identifiers to find the first few in the workspace without
      // carrying a list of two hundred back to the operator.
      refusedViews: refused.slice(0, 20),
    }),
    ...(madeBySomebodyElse && { madeBySomebodyElse }),
  };

  if (refused.length)
    return {
      status: 'blocked',
      version: null,
      details: {
        ...details,
        // One unverified view stops the batch, so the operator reads a
        // refusal rather than a partial success they have to reconcile.
        marked: 0,
        reason: madeBySomebodyElse
          ? 'views-made-by-somebody-else'
          : 'unverified-views',
      },
    };
  if (!marked.length)
    return { status: 'already-applied', version: null, details };

  return {
    status: 'ready',
    version,
    details,
    apply: async () => {
      const events: Event[] = [];
      for (const { row, attributes } of marked)
        events.push(
          await persistRepairAttributes(
            ctx,
            row,
            attributes as Parameters<typeof persistRepairAttributes>[2]
          )
        );
      return events;
    },
  };
}

export type { Selected as InlineViewSelection };
