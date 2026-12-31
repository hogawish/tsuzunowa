import type { RedoPlan } from './page-redo';
import type { RedoResult } from './page-redo-apply';

export type Language = 'en' | 'ja';
type Why = RedoPlan['left'][number]['why'];

const en = {
  page: 'Page',
  from: 'The text comes from this page, which stays as it is',
  nothing: 'Tsuzunowa already has what the export has. Nothing to write.',
  heading: 'What would be written',
  create: (kind: string, title: string) => `Add ${kind} "${title}"`,
  kinds: {
    page: 'the page',
    file: 'the attachment',
    database: 'the database',
    record: 'the row',
    database_view: 'the view',
  } as Record<string, string>,
  move: (title: string, to: string) => `Move "${title}" into "${to}"`,
  upload: (name: string) => `Send the contents of "${name}"`,
  body: (title: string) => `Replace the text of "${title}"`,
  title: (now: string, next: string) =>
    `Change the title "${now}" to "${next}"`,
  values: (title: string) => `Change the values of "${title}"`,
  now: 'goes away',
  next: 'is added',
  here: 'only in Tsuzunowa',
  same: 'The words are the same. The formatting or the order differs.',
  empty: '(empty)',
  more: (n: number) => `… and ${n} more`,
  edited: 'Somebody changed these since the import. They are left alone.',
  what: {
    body: 'text',
    title: 'title',
    values: 'values',
    place: 'place',
  } as Record<string, string>,
  overwrite: 'To replace them with what the export has, add',
  source: 'only in the export',
  left: 'What this does not bring over',
  why: {
    column: 'No column of that name and type',
    option: 'The column does not have this option',
    relation: 'The row this points to is not in Tsuzunowa',
    reference:
      'Not in Tsuzunowa, so the text keeps the name or a link to Notion',
    gone: 'Removed in Tsuzunowa, or not shown to this account',
    'same-name': 'Something of this name was put there by hand',
    'rows-not-checked':
      'Its rows were not looked at. Give the address of a row to redo it',
    'other-database': 'The export has this row in another database',
    'image-icon': 'The image used as an icon',
    place: 'The place it belongs in is not in Tsuzunowa',
  } as Record<Why, string>,
  apply: 'Nothing has been written. If this is right, run',
  chooseRow:
    'The export does not say which row this page belongs to. Choose one:',
  choosePage:
    'The export does not say which page has the text of this row. Choose one:',
  add: (link: string) => `and add  --with="${link}"`,
  none: 'No row fits. Find it in Tsuzunowa and add  --with="ADDRESS OF THE ROW"',
  done: 'Written.',
  busy: 'Somebody was working here just now, so it was left alone. Run the command again:',
  notMoved: 'Could not be moved:',
  saved: 'What was there before is in',
  rest: (n: number) => `${n} things are still to be written. Run it again.`,
  complete: 'Read back: Tsuzunowa has what the export has.',
};
const ja: typeof en = {
  page: 'ページ',
  from: '本文の元のページ(そのまま残ります)',
  nothing: 'Tsuzunowaの内容は、書き出しと同じです。入れるものはありません。',
  heading: '入れる内容',
  create: (kind, title) => `${kind}「${title}」を足す`,
  kinds: {
    page: 'ページ',
    file: '添付',
    database: 'データベース',
    record: '行',
    database_view: 'ビュー',
  },
  move: (title, to) => `「${title}」を「${to}」の中へ移す`,
  upload: (name) => `添付「${name}」の中身を送る`,
  body: (title) => `「${title}」の本文を入れ替える`,
  title: (now, next) => `題名「${now}」を「${next}」に変える`,
  values: (title) => `「${title}」の値を変える`,
  now: 'なくなる',
  next: '増える',
  here: 'Tsuzunowaだけにある',
  same: '文字は同じです。書式か順番が違います。',
  empty: '(空)',
  more: (n) => `… ほか${n}件`,
  edited: '取り込みのあとに、人が直した所です。上書きしません。',
  what: { body: '本文', title: '題名', values: '値', place: '場所' },
  overwrite: '書き出しの内容で上書きするなら、次を付けてください:',
  source: '書き出しだけにある',
  left: '入れられないもの',
  why: {
    column: '同じ名前と種類の列がありません',
    option: '列に、この選択肢がありません',
    relation: 'つながる先の行が、Tsuzunowaにありません',
    reference: 'Tsuzunowaに無いので、本文には名前かNotionへのリンクを残します',
    gone: 'Tsuzunowaで消されたか、このアカウントには見えません',
    'same-name': '同じ名前のものを、人が置いています',
    'rows-not-checked':
      'この中の行は見ていません。入れ直す行のURLを渡してください',
    'other-database': '書き出しでは、別のデータベースの行です',
    'image-icon': 'アイコンの画像',
    place: '入るはずの場所が、Tsuzunowaにありません',
  },
  apply: 'まだ何も書き込んでいません。この内容でよければ、次を動かします:',
  chooseRow:
    'どの行の本文かを、書き出しから決められません。行を1つ選んでください:',
  choosePage:
    'どのページがこの行の本文かを、書き出しから決められません。1つ選んでください:',
  add: (link) => `次を付ける:  --with="${link}"`,
  none: '合う行がありません。Tsuzunowaで行を探し、--with="行のURL" を付けてください。',
  done: '書き込みました。',
  busy: 'ちょうど人が直していたので、そのままにしました。もう一度動かしてください:',
  notMoved: '移せなかったもの:',
  saved: '入れる前の内容の控え:',
  rest: (n) => `まだ${n}件残っています。もう一度動かしてください。`,
  complete: '読み直して、書き出しと同じになったことを確かめました。',
};
const texts = { en, ja };

// A title must not be able to add lines to the report or colour it.
const plain = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim();

function lines(language: Language, found: string[], indent: string) {
  const t = texts[language];
  if (!found.length) return [indent + t.empty];
  const shown = found
    .slice(0, 12)
    .map((line) => indent + plain(line).slice(0, 160));
  if (found.length > 12) shown.push(indent + t.more(found.length - 12));
  return shown;
}

/** Only the lines that differ, unless both hold the same ones. */
function difference(now: string[], next: string[]) {
  const without = (from: string[], other: string[]) => {
    const rest = [...other];
    return from.filter((line) => {
      const at = rest.indexOf(line);
      if (at >= 0) rest.splice(at, 1);
      return at < 0;
    });
  };
  return { now: without(now, next), next: without(next, now) };
}

export function redoReport(
  plan: RedoPlan,
  {
    language,
    link,
    command,
    approval,
  }: {
    language: Language;
    link: (id: string) => string;
    command: string;
    approval?: string;
  }
) {
  const t = texts[language];
  const out: string[] = [
    `${t.page}: ${plain(plan.target.title)}`,
    '  ' + link(plan.target.id),
  ];
  if (plan.copiedFrom) out.push(`${t.from}:`, '  ' + link(plan.copiedFrom.id));
  const compare = (
    now: string[],
    next: string[],
    before: string,
    after: string
  ) => {
    const differs = difference(now, next);
    if (!differs.now.length && !differs.next.length) {
      out.push('    ' + t.same);
      return;
    }
    if (differs.now.length)
      out.push(`    ${before}:`, ...lines(language, differs.now, '      - '));
    if (differs.next.length)
      out.push(`    ${after}:`, ...lines(language, differs.next, '      + '));
  };
  out.push('');
  if (approval) out.push(t.heading);
  else out.push(t.nothing);
  for (const { kind, title } of plan.creates)
    out.push('  ' + t.create(t.kinds[kind] ?? kind, plain(title)));
  for (const { title, toTitle } of plan.moves)
    out.push('  ' + t.move(plain(title), plain(toTitle)));
  const added = new Set(plan.creates.map(({ id }) => id));
  for (const { id, name } of plan.uploads)
    if (!added.has(id)) out.push('  ' + t.upload(plain(name)));
  for (const { title, now, next, created } of plan.bodies)
    if (!created) {
      out.push('  ' + t.body(plain(title)));
      compare(now, next, t.now, t.next);
    }
  for (const change of plan.values) {
    if (change.name !== undefined)
      out.push('  ' + t.title(plain(change.title), plain(change.name)));
    if (change.lines.length) {
      out.push('  ' + t.values(plain(change.title)));
      for (const { column, now, next } of change.lines)
        out.push(
          `    ${plain(column)}: ${plain(now) || t.empty} → ${plain(next)}`
        );
    }
  }
  if (plan.edited.length) {
    out.push('', t.edited);
    for (const { title, what, now, source } of plan.edited) {
      out.push(`  ${plain(title)}: ${t.what[what]}`);
      compare(now, source, t.here, t.source);
    }
    out.push('  ' + t.overwrite);
    for (const id of new Set(plan.edited.map(({ id }) => id)))
      out.push(`    --overwrite="${link(id)}"`);
  }
  if (plan.left.length) {
    out.push('', t.left);
    for (const { title, why, names } of plan.left) {
      out.push(`  ${plain(title)}: ${t.why[why]}`);
      if (names.length) out.push(...lines(language, names, '      - '));
    }
  }
  if (approval) out.push('', t.apply, `  ${command} --approve=${approval}`);
  return out.join('\n') + '\n';
}

export function choiceReport(
  of: 'row' | 'page',
  candidates: { id: string; title: string; values: Map<string, string> }[],
  language: Language,
  link: (id: string) => string
) {
  const t = texts[language];
  if (!candidates.length) return t.none + '\n';
  const out = [of === 'row' ? t.chooseRow : t.choosePage];
  for (const { id, title, values } of candidates) {
    out.push('', '  ' + plain(title));
    for (const [name, value] of [...values].slice(0, 6))
      out.push(`    ${plain(name)}: ${plain(value).slice(0, 80)}`);
    out.push('    ' + t.add(link(id)));
  }
  return out.join('\n') + '\n';
}

export function resultReport(
  result: RedoResult,
  left: number,
  backup: string,
  language: Language
) {
  const t = texts[language];
  const out = ['', t.done, `${t.saved} ${backup}`];
  if (result.busy.length)
    out.push(t.busy, ...lines(language, result.busy, '  - '));
  if (result.notMoved.length)
    out.push(
      t.notMoved,
      ...result.notMoved.map(
        ({ title, reason }) => `  - ${plain(title)} (${reason})`
      )
    );
  out.push(left ? t.rest(left) : t.complete);
  return out.join('\n') + '\n';
}
