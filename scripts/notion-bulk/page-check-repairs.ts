import type { z } from 'zod/v4';

import {
  attributes,
  unverifiedZipChecks,
  type PlannedNode,
} from './checkpoint';
import {
  compareSides,
  findPage,
  readLive,
  showsAnother,
  without,
  type Difference,
  type LiveReader,
  type LiveState,
  type Plan,
  type Side,
} from './page-check';
import {
  isAddedRow,
  isDetachedBody,
  isRowWithoutPage,
  pagesForRow,
  rowsForPage,
} from './page-check-pairs';
import type { followupSelectionSchema } from './repair-preview';

/** The repairPreview of a run file, as repair-prepare reads it. */
export type Repair =
  | z.input<typeof followupSelectionSchema>
  | { proposedOutput: string; tablePath: string };

export type Proposal =
  | {
      kind: 'row-body';
      page: Side;
      row: Side;
      /** Who joined the two: a newer reading of the export, or a person. */
      basis: 'newer' | 'chosen';
      /** The row shows nothing but its body is not empty. */
      blank: boolean;
      /** The row has text of its own, which stays above what is added. */
      below: boolean;
      /** What the row will show as a link to the page it came from. */
      links: string[];
      pageEdited: boolean;
      repair: Repair;
    }
  | { kind: 'parent'; from: string; to: string; repair: Repair }
  | { kind: 'table'; name: string; repair: Repair };

/** Nothing is proposed, because a person has to decide or has already. */
export type Held =
  | { reason: 'choose-row' | 'choose-page'; candidates: Side[] }
  | { reason: 'choose-parent' }
  | { reason: 'row-has-text'; row: Side; lines: string[] }
  | { reason: 'already-copied'; page: Side; row: Side }
  | { reason: 'gone'; title: string }
  | { reason: 'moved'; to: string }
  | { reason: 'not-applied' }
  | { reason: 'not-vouched' }
  /** The row a person chose is outside the database the import reported. */
  | { reason: 'other-database' }
  /** The newer plan has it inside something this import does not have. */
  | { reason: 'new-place'; to: string };

export type PageCheck = {
  subject: Side;
  notionId: string | undefined;
  /** What the import itself reported about this page. */
  reported: ('row-body' | 'parent')[];
  newer:
    | { status: 'none' }
    | { status: 'missing'; sameZip: boolean }
    | {
        status: 'read';
        sameZip: boolean;
        side: Side;
        differences: Difference[];
      };
  live: LiveState;
  proposals: Proposal[];
  held: Held[];
  /** What a newer reading has otherwise, and no repair changes. */
  left: Difference[];
};

export async function checkPage({
  old,
  row,
  newer,
  newerOutput,
  other,
  append = false,
  client,
}: {
  old: Plan;
  row: PlannedNode;
  newer?: Plan;
  newerOutput?: string;
  /** The row, page or parent a person chose to go with this one. */
  other?: PlannedNode;
  /** Add below text the row already has. */
  append?: boolean;
  client?: LiveReader;
}): Promise<PageCheck> {
  if (
    other &&
    (other.id === row.id ||
      (attributes(row).type === 'record' && attributes(other).type !== 'page'))
  )
    throw new Error(
      'The address after --with does not go with this one. For a row, name a page. For a page, name its row or the place it belongs in.'
    );
  const live = (node: PlannedNode): Promise<LiveState> =>
    client
      ? readLive(client, old, node)
      : Promise.resolve({ status: 'not-read' });
  const subject = old.side(row);
  // Rows are named by their place in the table, so only a reading of the
  // same ZIP says anything about which row a page belongs to.
  const sameZip = !!newer && newer.sha256 === old.sha256;
  const vouches = sameZip && !!newerOutput && !unverifiedZipChecks(newer.db);
  const planned = newer?.byPath(row.path);
  const side = planned && newer!.side(planned);
  const unresolved = (old.summary.unresolvedParents ?? []).includes(row.path);
  const detached = isDetachedBody(old, row);
  const check: PageCheck = {
    subject,
    notionId: old.notionId(row),
    reported: [
      ...(detached ? (['row-body'] as const) : []),
      ...(unresolved ? (['parent'] as const) : []),
    ],
    newer: !newer
      ? { status: 'none' }
      : side
        ? {
            status: 'read',
            sameZip,
            side,
            differences: compareSides(subject, side),
          }
        : { status: 'missing', sameZip },
    live: await live(row),
    proposals: [],
    held: [],
    left: [],
  };
  if (row.created !== 1) {
    check.held.push({ reason: 'not-applied' });
    return check;
  }
  if (check.live.status === 'unavailable') {
    check.held.push({ reason: 'gone', title: subject.title });
    return check;
  }
  const differences =
    check.newer.status === 'read' ? check.newer.differences : [];

  const joined = subject.kind === 'page' && side?.kind === 'record';
  const chosen = other && attributes(other).type;
  const asPage =
    subject.kind === 'page' &&
    (detached || joined || chosen === 'record') &&
    (!chosen || chosen === 'record');
  const asRow =
    subject.kind === 'record' &&
    (chosen === 'page' || (!chosen && isRowWithoutPage(row)));
  if (asPage || asRow) {
    const pairing = asPage
      ? rowsForPage(old, row, sameZip ? newer : undefined)
      : pagesForRow(old, row, sameZip ? newer : undefined);
    const partner = other ?? pairing.decided;
    if (partner) {
      const [page, record] = asPage ? [row, partner] : [partner, row];
      await proposeRowBody(page, record, partner === pairing.decided);
    } else
      check.held.push({
        reason: asPage ? 'choose-row' : 'choose-page',
        candidates: pairing.candidates.map((node) => old.side(node)),
      });
    return check;
  }

  const moved = check.live.status === 'read' && check.live.moved;
  let placed = false;
  if (subject.kind !== 'record') {
    const above = planned && newer!.byId(planned.parent_id);
    const was = old.byId(row.parent_id);
    const to = other ?? (above && old.byPath(above.path));
    if (other || (above && above.path !== was?.path)) {
      placed = true;
      const settled =
        !other || (sameZip && above?.path === other.path) || unresolved;
      if (moved)
        check.held.push({ reason: 'moved', to: to ? old.side(to).title : '' });
      else if (!to)
        check.held.push({
          reason: 'new-place',
          to: side!.place.join(' / '),
        });
      else if (to.created !== 1 || !settled || (!unresolved && !vouches))
        check.held.push({ reason: 'not-vouched' });
      else
        check.proposals.push({
          kind: 'parent',
          from: subject.place.join(' / '),
          to: [...old.side(to).place, old.side(to).title].join(' / '),
          repair: {
            kind: 'parent',
            nodePath: row.path,
            parentPath: to.path,
            ...(!unresolved && { proposedOutput: newerOutput }),
          },
        });
    } else if (unresolved) check.held.push({ reason: 'choose-parent' });
  }

  let tables = false;
  if (subject.kind === 'page' && vouches)
    for (const copy of old.children(row.id)) {
      if (!/^#inline-db-\d+$/.test(copy.path.slice(row.path.length))) continue;
      if (!newer!.byPath(copy.path + '#linked-view')) continue;
      tables = true;
      check.proposals.push({
        kind: 'table',
        name: old.side(copy).title,
        repair: { proposedOutput: newerOutput!, tablePath: copy.path },
      });
    }

  check.left = differences.filter(
    ({ what, before, after }) =>
      !(what === 'place' && placed) &&
      !(
        what === 'body' &&
        tables &&
        [...before, ...after].every((line) => line.startsWith('[database] '))
      )
  );
  return check;

  async function proposeRowBody(
    page: PlannedNode,
    record: PlannedNode,
    decided: boolean
  ) {
    const from = old.side(page);
    const to = old.side(record);
    const reading = sameZip ? newer!.byPath(page.path) : undefined;
    if (
      reading &&
      attributes(reading).type === 'record' &&
      !isAddedRow(newer!, page.path)
    )
      // The row has its values from the table. Those the page knows better
      // are not part of its body, so no repair brings them over.
      check.left = compareSides(to, newer!.side(reading)).filter(
        ({ what }) => what === 'values' || what === 'title'
      );
    if (page.created !== 1 || record.created !== 1) {
      check.held.push({ reason: 'not-applied' });
      return;
    }
    const report = (old.summary.rowBodyDifferences ?? []).find(
      ({ path }) => path === page.path
    );
    const known = !!report;
    if (
      report?.databasePath &&
      report.databasePath !== old.byId(record.parent_id)?.path
    ) {
      check.held.push({ reason: 'other-database' });
      return;
    }
    const vouched =
      vouches &&
      !!reading &&
      attributes(reading).type === 'record' &&
      newer!.byId(reading.parent_id)?.path === old.byId(record.parent_id)?.path;
    if (!known && !vouched) {
      check.held.push({ reason: 'not-vouched' });
      return;
    }
    const pageLive = page === row ? check.live : await live(page);
    const rowLive = record === row ? check.live : await live(record);
    for (const [state, { title }] of [
      [pageLive, from],
      [rowLive, to],
    ] as const)
      if (state.status === 'unavailable') {
        check.held.push({ reason: 'gone', title });
        return;
      }
    const shown = pageLive.status === 'read' ? pageLive.lines : from.lines;
    const text = shown.filter((line) => !showsAnother(line));
    const present = rowLive.status === 'read' ? rowLive.lines : to.lines;
    if (present.length && text.length && !without(text, present).length) {
      check.held.push({ reason: 'already-copied', page: from, row: to });
      return;
    }
    if (present.length && !append) {
      check.held.push({ reason: 'row-has-text', row: to, lines: present });
      return;
    }
    const blank =
      !present.length && rowLive.status === 'read' && rowLive.blocks > 0;
    check.proposals.push({
      kind: 'row-body',
      page: from,
      row: to,
      basis: decided ? 'newer' : 'chosen',
      blank,
      below: present.length > 0,
      links: shown.filter(showsAnother),
      pageEdited:
        pageLive.status === 'read' &&
        pageLive.changes.some(({ what }) => what === 'body'),
      repair: {
        kind: 'row-body',
        sourcePath: page.path,
        recordPath: record.path,
        mode: blank || present.length ? 'append' : 'fill-empty',
        ...(!known && { proposedOutput: newerOutput }),
      },
    });
  }
}

/** The page behind an address, when there is exactly one. */
export function onePage(
  plan: Plan,
  address: string,
  link: (id: string) => string
) {
  const found = findPage(plan, address);
  if (found.status === 'found') return found.row;
  throw new Error(
    'That Notion page was imported more than once. Give one of these addresses instead:\n' +
      found.rows.map(({ id }) => '  ' + link(id)).join('\n')
  );
}
