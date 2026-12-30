import type { Difference, Side } from './page-check';
import type { Held, PageCheck, Proposal } from './page-check-repairs';

export type Language = 'en' | 'ja';

const LINES = 5;
const WIDTH = 100;

const en = {
  kinds: { page: 'page', database: 'database', record: 'row' },
  what: {
    kind: 'Kind',
    title: 'Title',
    place: 'Place',
    values: 'Values',
    body: 'Text',
    files: 'Attachments',
  },
  shown: {
    file: 'Attachment',
    tempFile: 'Attachment',
    page: 'Page',
    folder: 'Folder',
    database: 'Database',
  },
  checked: 'Page',
  place: 'Place',
  top: 'top of the import',
  open: 'Open',
  notion: 'Notion',
  notionNote:
    'Not read by this command. Open it and compare it with what is below.',
  notionNone: 'This row came from the table alone, so its page is not known.',
  export: 'In the export',
  imported: '1. As it was imported',
  body: (lines: number, files: number) =>
    `${lines} lines of text, ${files} attachments`,
  empty: 'no text',
  reported: {
    'row-body': 'The import reported a text it could not join to a row.',
    parent: 'The import reported that it could not tell where this belongs.',
  },
  newer: '2. The export read again by the newer plan',
  newerNone: 'No newer plan was given (proposed).',
  newerMissing: 'The newer plan has nothing at this place in the export.',
  newerJoined: 'The newer plan joined this row to a page of the export.',
  otherZip:
    'It was made from another ZIP, so it can also show changes made in Notion since.',
  same: 'Same as imported.',
  live: '3. In Tsuzunowa now',
  liveNone: 'Not read (--offline).',
  liveGone:
    'Not there, or not shown to this account. It may have been deleted.',
  liveSame: 'Unchanged since the import.',
  liveResaved:
    'The words are as imported, but the text was saved again. Its formatting may have been changed.',
  liveEdited: 'People changed it after the import:',
  liveMoved: 'It was moved after the import.',
  before: '-',
  after: '+',
  more: (count: number) => `… and ${count} more`,
  order: 'the same lines in another order',
  proposals: 'Proposed repairs',
  noProposals: 'Proposed repairs: none',
  proposal: (n: number) => `Repair ${n}`,
  rowBody: (page: string, row: string) =>
    `Copy the text of the page "${page}" into the row "${row}".`,
  basis: {
    newer:
      'Why this row: the newer plan joined the page to it, and no other row fits.',
    chosen: 'Why this row: you chose it.',
  },
  fixes: 'Repaired',
  stays: 'Not repaired',
  textFixed: 'The words, tables and toggles appear in the row.',
  links: (count: number) =>
    `${count} embedded items become links to the page they are on now:`,
  keepPage:
    'The page stays where it is. Keep it: the links lead to it, and addresses of the page still open it.',
  valueTable:
    'If the page starts with a table of the values of the row, the table is copied too.',
  blank: 'The row holds only empty paragraphs, so the text goes below them.',
  below: 'The row has text of its own. It is kept, and this goes below it.',
  pageEdited:
    'The page was edited after the import. The text as it is now is copied.',
  parent: (from: string, to: string) => `Move it from "${from}" to "${to}".`,
  parentFixed:
    'It keeps its address, and everything inside it moves along with it.',
  parentStays: 'Who can see it has to stay the same, or the repair stops.',
  table: (name: string) =>
    `Show the original database where the page has a copy of it, "${name}".`,
  tableFixed: 'The page shows the rows of the original database.',
  tableStays: 'The copy and its rows are kept.',
  next: 'Next',
  prepare: 'Look at the change without making it:',
  approve: 'If it is right, make it with the approval number that was shown:',
  again: 'Then run this check again.',
  held: 'Needs a person',
  left: 'Not repaired by these tools',
  leftNote: 'The newer plan reads these differently. Correct them by hand.',
  nothing:
    'The import and the newer plan agree. If Notion differs, the page was changed after the export or the export does not have it. If only the screen looks wrong, importing again does not help.',
  nothingAlone:
    'No repair is known from the import alone. Give a newer plan to compare with (proposed).',
  choose: {
    'choose-row':
      'The row this page belongs to is not certain. Choose one and add its address:',
    'choose-page':
      'The page that holds the text of this row is not certain. Choose one and add its address:',
  },
  noCandidates: {
    'choose-row':
      'No empty row was found near this page. If you know the row, add its address:',
    'choose-page':
      'The export has no page left for this row, so its text is not in the export. If you know the page, add its address:',
  },
  chooseParent:
    'Where this belongs is not known. Add the address of the page it belongs in:',
  rowHasText: (row: string) =>
    `The row "${row}" already has text, so nothing is proposed. To keep that text and add the page below it, add --append.`,
  alreadyCopied: (row: string) =>
    `The row "${row}" already has the text of the page. There is nothing to do.`,
  gone: (title: string) =>
    `"${title}" is not there, or not shown to this account. Nothing is proposed.`,
  movedHeld: (to: string) =>
    `Somebody moved it after the import, so no move is proposed. The place found now is "${to}".`,
  otherDatabase:
    'The import found the database this page belongs to, and the chosen row is in another one.',
  newPlace: (to: string) =>
    `The newer plan has it in "${to}", which this import does not have. Move it by hand.`,
  notApplied: 'The import has not finished sending this page. Run apply first.',
  notVouched:
    'The import did not report this, and no newer plan of the same ZIP with all its checks made confirms it. The repair tools do not accept it.',
};

const ja: typeof en = {
  kinds: { page: 'ページ', database: 'データベース', record: '行' },
  what: {
    kind: '種類',
    title: '題名',
    place: '場所',
    values: '値',
    body: '本文',
    files: '添付',
  },
  shown: {
    file: '添付',
    tempFile: '添付',
    page: 'ページ',
    folder: 'フォルダ',
    database: 'データベース',
  },
  checked: '調べたページ',
  place: '場所',
  top: '取り込みのいちばん上',
  open: '開く',
  notion: 'Notion',
  notionNote: 'このコマンドは読みません。開いて、下の内容と見比べてください。',
  notionNone: '表だけから作った行なので、Notionのページは分かりません。',
  export: '書き出しの中',
  imported: '1. 取り込んだとき',
  body: (lines, files) => `本文${lines}行、添付${files}件`,
  empty: '本文なし',
  reported: {
    'row-body': '取り込みの報告: どの行の本文か分からなかった。',
    parent: '取り込みの報告: どこに置くか分からなかった。',
  },
  newer: '2. 書き出しを新しい計画で読み直すと',
  newerNone: '新しい計画の指定がありません(proposed)。',
  newerMissing: '新しい計画には、書き出しの同じ場所のものがありません。',
  newerJoined: '新しい計画では、この行は書き出しのページと結び付いています。',
  otherZip:
    '別のZIPから作った計画です。書き出しの後にNotionで変わった所も、違いに出ます。',
  same: '取り込んだときと同じ。',
  live: '3. いまのTsuzunowa',
  liveNone: '読んでいません(--offline)。',
  liveGone:
    '見つからないか、このアカウントには見えません。消された可能性があります。',
  liveSame: '取り込んだときのまま。',
  liveResaved:
    '文字は取り込んだときと同じですが、保存し直されています。書式が変わった可能性があります。',
  liveEdited: '取り込んだ後に、人が直しています:',
  liveMoved: '取り込んだ後に、別の場所へ移されています。',
  before: '-',
  after: '+',
  more: (count) => `… ほか${count}件`,
  order: '同じ行で、順番だけが違います',
  proposals: '直す案',
  noProposals: '直す案: ありません',
  proposal: (n) => `案${n}`,
  rowBody: (page, row) => `ページ「${page}」の本文を、行「${row}」へ写します。`,
  basis: {
    newer:
      'この行にする理由: 新しい計画がこのページと結び付けた行で、ほかに合う行がありません。',
    chosen: 'この行にする理由: 人が選びました。',
  },
  fixes: '直るもの',
  stays: '直らないもの',
  textFixed: '文字、表、トグルが、行の中に出ます。',
  links: (count) =>
    `埋め込まれた${count}件は、いまあるページへのリンクになります:`,
  keepPage:
    '元のページは、いまの場所に残ります。リンクの先なので、消さないでください。ページのURLも、これまでどおり開けます。',
  valueTable: 'ページの頭に、行の値を並べた表があれば、それも写ります。',
  blank: '行には空の段落だけがあるので、その下に入れます。',
  below: '行にはもう本文があります。それを残して、下に足します。',
  pageEdited:
    '元のページは、取り込んだ後に人が直しています。いまの内容を写します。',
  parent: (from, to) => `「${from}」から「${to}」へ移します。`,
  parentFixed: 'URLは変わりません。中のページも一緒に移ります。',
  parentStays: '見える人が変わる移動は、補修の側で止まります。',
  table: (name) =>
    `表の写し「${name}」の代わりに、元のデータベースを見せます。`,
  tableFixed: 'ページに、元のデータベースの行が出ます。',
  tableStays: '写しと、その行は残ります。',
  next: '次に打つコマンド',
  prepare: '変わる内容を見る(まだ直しません):',
  approve: '内容がよければ、表示された承認の番号を付けて直す:',
  again: '直したら、このコマンドをもう一度動かして確かめます。',
  held: '人が決めること',
  left: 'この道具では直せないもの',
  leftNote: '新しい計画では、次の所が違います。画面で直してください。',
  nothing:
    '取り込んだときと新しい計画は同じです。Notionと違うなら、書き出しの後に変わったか、書き出しに入っていません。画面の見え方だけがおかしいなら、入れ直しても直りません。',
  nothingAlone:
    '取り込みの記録だけでは、直し方が分かりません。比べる新しい計画を指定してください(proposed)。',
  choose: {
    'choose-row':
      'このページがどの行の本文か、1つに決まりません。選んで、そのURLを付けてください:',
    'choose-page':
      'この行の本文がどのページか、1つに決まりません。選んで、そのURLを付けてください:',
  },
  noCandidates: {
    'choose-row':
      '近くに、本文の無い行が見つかりません。行が分かれば、そのURLを付けてください:',
    'choose-page':
      '書き出しに、この行に合うページが残っていません。本文は書き出しに入っていないようです。ページが分かれば、そのURLを付けてください:',
  },
  chooseParent:
    'どこに置くか分かりません。入れたいページのURLを付けてください:',
  rowHasText: (row) =>
    `行「${row}」にはもう本文があるので、案を出しません。その本文を残して下に足すなら、--append を付けてください。`,
  alreadyCopied: (row) =>
    `行「${row}」には、このページの本文がもう入っています。することはありません。`,
  gone: (title) =>
    `「${title}」が見つからないか、このアカウントには見えません。案を出しません。`,
  movedHeld: (to) =>
    `取り込んだ後に人が移しているので、移す案を出しません。いま分かる置き場所は「${to}」です。`,
  otherDatabase:
    'このページがどのデータベースのものかは取り込みで分かっていて、選んだ行は別のデータベースにあります。',
  newPlace: (to) =>
    `新しい計画での場所は「${to}」ですが、今回の取り込みにはその場所がありません。画面で移してください。`,
  notApplied:
    'このページは、まだ送り終わっていません。先に apply を終えてください。',
  notVouched:
    '取り込みの報告に載っておらず、同じZIPを確かめながら作った新しい計画の裏付けもありません。補修の道具は受け付けません。',
};

const texts = { en, ja };

// Titles come from the pages. Nothing in them may move the cursor or colour
// the terminal, or pass for a line of this report.
const clean = (value: string) => {
  return value
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};
const plain = (value: string) => {
  const text = clean(value);
  return text.length > WIDTH ? text.slice(0, WIDTH) + '…' : text;
};

// The end of a path tells more than its beginning.
const ending = (value: string) => {
  const text = clean(value);
  return text.length > WIDTH ? '…' + text.slice(-WIDTH) : text;
};

export function pageCheckReport(
  check: PageCheck,
  {
    language,
    link,
    command,
    files,
  }: {
    language: Language;
    link: (id: string) => string;
    /** This command as it was typed, for the one to run next. */
    command: string;
    /** The run file written for each proposal. */
    files: string[];
  }
) {
  const t = texts[language];
  const lines: string[] = [];
  const say = (depth: number, text: string) =>
    lines.push('  '.repeat(depth) + text);
  const some = (depth: number, mark: string, items: string[]) => {
    for (const item of items.slice(0, LINES))
      say(depth, mark + ' ' + plain(item));
    if (items.length > LINES) say(depth, t.more(items.length - LINES));
  };
  const differences = (depth: number, found: Difference[]) => {
    for (const { what, before, after } of found) {
      const name = (item: string) =>
        what === 'kind' ? t.kinds[item as Side['kind']] : item;
      say(depth, t.what[what] + ':');
      if (!before.length && !after.length) say(depth + 1, t.order);
      some(depth + 1, t.before, before.map(name));
      some(depth + 1, t.after, after.map(name));
    }
  };
  const where = (side: Side) => plain(side.place.join(' / ')) || t.top;
  const { subject, live, newer } = check;

  say(0, `${t.checked}: ${plain(subject.title)} (${t.kinds[subject.kind]})`);
  say(1, `${t.place}: ${where(subject)}`);
  say(1, `${t.open}: ${link(subject.id)}`);
  if (check.notionId) {
    say(1, `${t.notion}: https://www.notion.so/${check.notionId}`);
    say(2, t.notionNote);
  } else say(1, `${t.notion}: ${t.notionNone}`);
  say(1, `${t.export}: ${ending(subject.path)}`);

  say(0, '');
  say(0, t.imported);
  if (subject.kind !== 'database')
    say(
      1,
      subject.lines.length || subject.files.length
        ? t.body(subject.lines.length, subject.files.length)
        : t.empty
    );
  for (const reported of check.reported) say(1, t.reported[reported]);

  say(0, '');
  say(0, t.newer);
  const joined = check.proposals.some(
    (item) =>
      item.kind === 'row-body' &&
      item.basis === 'newer' &&
      item.row.id === subject.id
  );
  if (newer.status !== 'none' && !newer.sameZip) say(1, t.otherZip);
  if (newer.status === 'none') say(1, t.newerNone);
  else if (newer.status === 'missing')
    say(1, joined ? t.newerJoined : t.newerMissing);
  else if (!newer.differences.length) say(1, t.same);
  else differences(1, newer.differences);

  say(0, '');
  say(0, t.live);
  if (live.status === 'not-read') say(1, t.liveNone);
  else if (live.status === 'unavailable') say(1, t.liveGone);
  else {
    if (live.moved) say(1, t.liveMoved);
    if (live.changes.length) {
      say(1, t.liveEdited);
      differences(2, live.changes);
    } else if (live.resaved) say(1, t.liveResaved);
    else if (!live.moved) say(1, t.liveSame);
  }

  say(0, '');
  say(0, check.proposals.length ? t.proposals : t.noProposals);
  check.proposals.forEach((item, n) => propose(item, n));
  if (check.held.length) {
    say(0, '');
    say(0, t.held);
    for (const item of check.held) hold(item);
  }
  if (check.left.length) {
    say(0, '');
    say(0, t.left);
    say(1, t.leftNote);
    differences(1, check.left);
  }
  if (!check.proposals.length && !check.held.length && !check.left.length)
    say(1, newer.status === 'none' ? t.nothingAlone : t.nothing);
  return lines.join('\n') + '\n';

  function propose(item: Proposal, n: number) {
    const fixed: string[] = [];
    const stays: string[] = [];
    let links: string[] = [];
    say(1, `${t.proposal(n + 1)}`);
    if (item.kind === 'row-body') {
      say(2, t.rowBody(plain(item.page.title), plain(item.row.title)));
      say(2, t.basis[item.basis]);
      say(3, link(item.page.id));
      say(3, '→ ' + link(item.row.id));
      if (item.pageEdited) say(2, t.pageEdited);
      if (item.blank) say(2, t.blank);
      if (item.below) say(2, t.below);
      fixed.push(t.textFixed);
      links = item.links;
      stays.push(t.keepPage, t.valueTable);
    } else if (item.kind === 'parent') {
      say(2, t.parent(plain(item.from) || t.top, plain(item.to)));
      fixed.push(t.parentFixed);
      stays.push(t.parentStays);
    } else {
      say(2, t.table(plain(item.name)));
      fixed.push(t.tableFixed);
      stays.push(t.tableStays);
    }
    say(2, t.fixes + ':');
    for (const text of fixed) say(3, '- ' + text);
    say(2, t.stays + ':');
    if (links.length) {
      say(3, '- ' + t.links(links.length));
      some(
        4,
        '·',
        links.map((line) => {
          const [, type, name] = /^\[(\w+)\] (.*)$/s.exec(line)!;
          return t.shown[type as keyof typeof t.shown] + ': ' + name;
        })
      );
    }
    for (const text of stays) say(3, '- ' + text);
    const run = 'npm run notion:bulk -w scripts -- ';
    say(2, t.next + ':');
    say(3, t.prepare);
    say(4, `${run}repair-prepare "${files[n]}"`);
    say(3, t.approve);
    say(4, `${run}repair-apply "${files[n]}" --approve=APPROVAL`);
    say(3, t.again);
  }

  function hold(item: Held) {
    switch (item.reason) {
      case 'choose-row':
      case 'choose-page':
        say(
          1,
          (item.candidates.length ? t.choose : t.noCandidates)[item.reason]
        );
        say(2, command + ' --with=URL');
        for (const side of item.candidates) {
          say(2, `- ${plain(side.title)} (${where(side)})`);
          say(3, link(side.id));
          some(
            3,
            '·',
            side.kind === 'record'
              ? [...side.values].map(([name, value]) => name + ': ' + value)
              : side.lines
          );
        }
        break;
      case 'choose-parent':
        say(1, t.chooseParent);
        say(2, command + ' --with=URL');
        break;
      case 'row-has-text':
        say(1, t.rowHasText(plain(item.row.title)));
        some(2, '·', item.lines);
        break;
      case 'already-copied':
        say(1, t.alreadyCopied(plain(item.row.title)));
        break;
      case 'gone':
        say(1, t.gone(plain(item.title)));
        break;
      case 'moved':
        say(1, t.movedHeld(plain(item.to)));
        break;
      case 'not-applied':
        say(1, t.notApplied);
        break;
      case 'other-database':
        say(1, t.otherDatabase);
        break;
      case 'new-place':
        say(1, t.newPlace(plain(item.to)));
        break;
      case 'not-vouched':
        say(1, t.notVouched);
    }
  }
}
