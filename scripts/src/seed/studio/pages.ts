import {
  bold,
  bullets,
  callout,
  columns,
  database,
  divider,
  gray,
  h2,
  h3,
  labelledTable,
  link,
  linkedView,
  p,
  page,
  steps,
  todos,
  toggle,
  type BlockSpec,
  type Inline,
} from './blocks';
import type { PageSpec } from './builder';
import { icons } from './icons';

const links = (...items: [label: string, page: string][]): Inline[] =>
  items.flatMap(([label, key], index) => [
    ...(index > 0 ? [gray('　・　')] : []),
    link(label, key),
  ]);
const menu = (...items: [label: string, page: string, about: string][]) =>
  bullets(
    ...items.map(([label, key, about]) => [
      link(label, key),
      gray(`\u3000${about}`),
    ])
  );
const footer = p(gray('この会社、作品、人物はすべて架空の見本です。'));

const nmhTop: PageSpec = {
  key: 'nmh-top',
  name: 'NMH スタジオ Top',
  icon: icons.clapper,
  parent: 'studio',
  body: [
    callout(
      '🎬',
      null,
      p(
        links(
          ['はじめての方へ', 'welcome'],
          ['このページについて', 'about'],
          ['RKT スタジオ Top', 'rkt-top']
        )
      ),
      divider(),
      h2(bold('プロジェクト', 'blue')),
      linkedView('projects', '動いている作品'),
      divider(),
      columns(
        [
          h2(bold('社内情報', 'blue')),
          menu(
            ['スタッフリスト', 'staff-page', '所属と担当'],
            ['議事録', 'meetings-page', '定例と作品ごとの打ち合わせ'],
            ['社内ルール', 'rules', '勤務、休暇、データの扱い'],
            ['リーダーのページ', 'leaders', '年間の予定']
          ),
        ],
        [
          h2(bold('制作資料', 'blue')),
          menu(
            ['ツール', 'tools-page', '社内ツールの一覧'],
            ['手順書', 'manuals-page', '入社、制作、納品'],
            ['勉強会', 'talks', '次回の内容と過去の記録'],
            ['Tips・用語集', 'wiki-page', '制作のコツとトラブル対応']
          ),
        ]
      ),
      divider(),
      h2(bold('急ぎのタスク', 'blue')),
      linkedView('tasks', '急ぎ'),
      divider(),
      h2(bold('チーム', 'blue')),
      linkedView('teams', 'チーム一覧')
    ),
    toggle(
      gray('元データ'),
      callout(
        '🔒',
        'gray',
        p(
          bold(
            'ページに出ている一覧の元データです。名前や場所を変えないでください。',
            'red'
          )
        ),
        divider(),
        ...[
          'projects',
          'tasks',
          'teams',
          'staff',
          'meetings',
          'wiki',
          'manuals',
          'tools',
        ].map(database)
      )
    ),
    footer,
  ],
};

const rktTop: PageSpec = {
  key: 'rkt-top',
  name: 'RKT スタジオ Top',
  icon: icons.rocket,
  parent: 'studio',
  body: [
    labelledTable(
      [
        {
          label: '部活',
          cells: [
            links(
              ['フットサル', 'futsal'],
              ['ボードゲーム', 'board-games'],
              ['写真', 'photo'],
              ['料理', 'cooking']
            ),
          ],
        },
        {
          label: 'スタジオ',
          cells: [
            links(
              ['フロアマップ', 'floor-map'],
              ['スタッフ', 'rkt-staff'],
              ['ブログ', 'blog-page']
            ),
          ],
        },
      ],
      [160, 520]
    ),
    columns(
      [
        h3('データベース', 'blue'),
        p(bold('予約・貸し出し')),
        database('booths'),
        database('equipment'),
        p(bold('予定・記録')),
        database('events'),
        database('blog'),
        page('rkt-wiki'),
        p(bold('手引き')),
        page('welcome'),
        page('rkt-manual'),
        toggle(
          gray('その他'),
          page('practice'),
          p(link('元データの場所（NMH スタジオ Top）', 'nmh-top'))
        ),
      ],
      [
        h3('お知らせ', 'blue'),
        callout(
          '📣',
          'blue',
          p(bold('見学会の準備をしています')),
          p('手伝える人は、イベントのページに名前を書いてください。')
        ),
        toggle(
          bold('今月の提出物'),
          todos('x 勤務表', 'x 交通費の精算', '来月の休暇予定')
        ),
        h3('よく使うページ'),
        callout(
          '💎',
          'gray',
          p(bold('打ち合わせ')),
          p(link('RKT スタジオ定例', 'rkt-meetings')),
          p(link('CG定例', 'cg-meetings')),
          p(link('リーダー定例', 'leader-meetings'))
        ),
        callout(
          '✏️',
          'gray',
          p(bold('メモ')),
          page('memo'),
          page('suggestions')
        ),
      ]
    ),
    h2('今月の予定', 'blue'),
    linkedView('events', 'カレンダー'),
    h2('RKT スタジオのタスク', 'blue'),
    linkedView('tasks', 'RKT スタジオ'),
    footer,
  ],
};

const under =
  (parent: string) =>
  (
    key: string,
    name: string,
    icon: string,
    ...body: BlockSpec[]
  ): PageSpec => ({
    key,
    name,
    icon,
    parent,
    body,
  });
const nmh = under('nmh-top');
const rkt = under('rkt-top');

export const pages: PageSpec[] = [
  nmhTop,
  rktTop,
  nmh(
    'about',
    'このページについて',
    icons.compass,
    p(
      'NMH スタジオで使う情報の入り口です。迷ったら、いちばん上のページに戻ってください。'
    ),
    h2('考え方'),
    bullets(
      '同じ情報を2か所に書かない。一覧は、元データを別の見方で出したものです。',
      '見つけた人が直す。間違いに気づいたら、そのまま書き換えてください。',
      '古くなったものは、消さずに題の頭に「古い」と付ける。'
    ),
    p(link('NMH スタジオ Topへ戻る', 'nmh-top'))
  ),
  nmh(
    'welcome',
    'はじめての方へ',
    icons.seedling,
    callout(
      '🌱',
      'green',
      p(
        'ようこそ。最初の1週間は、覚えることより慣れることを大事にしてください。'
      )
    ),
    h2('用意してあるもの'),
    labelledTable(
      [
        { label: '席', cells: ['名前の札を置いてあります'] },
        { label: '機材', cells: ['電源を入れれば使えます'] },
        { label: '相談相手', cells: ['同じチームの1人が、1週間そばにいます'] },
      ],
      [140, 420]
    ),
    h2('最初に読むもの'),
    linkedView('manuals', '入社'),
    h2('困ったら'),
    steps('隣の人に聞く', 'Tips・用語集を探す', 'チームのリーダーに相談する')
  ),
  nmh(
    'manuals-page',
    '手順書',
    icons.notepad,
    p(
      '作業の手順を、場面ごとに分けています。手順が変わったら、その日のうちに直してください。'
    ),
    linkedView('manuals', '場面ごと')
  ),
  nmh(
    'wiki-page',
    'Tips・用語集',
    icons.books,
    p('コツ、用語、トラブルの記録です。1つの記事は、3分で読める長さにします。'),
    linkedView('wiki', '一覧')
  ),
  nmh(
    'tools-page',
    'ツール',
    icons.tools,
    p('社内で作った道具です。「お試し」のものは、感想を歓迎します。'),
    linkedView('tools', '一覧')
  ),
  nmh(
    'talks',
    '勉強会',
    icons.sparkles,
    p('月に1回、持ち回りで発表します。1人5〜10分です。'),
    h2('次回の発表'),
    todos(
      'x ひかる: 星の撮り方',
      'x こだま: パンのふくらみと煙の動き',
      'れん: 模型の塗り分け'
    ),
    toggle(
      'これまでの発表',
      bullets(
        'しずく: 踊りから学ぶ「間」',
        'みのる: 自転車の仕組みとリグ',
        'そら: 夕焼けの色を数える'
      )
    )
  ),
  nmh(
    'rules',
    '社内ルール',
    icons.handshake,
    toggle(
      '働く時間',
      bullets(
        '10時から16時は、なるべく全員がそろいます。',
        '遅くなる日は、朝のうちに予定表へ書きます。'
      )
    ),
    toggle(
      '休みの取り方',
      steps('予定表に書く', 'チームのリーダーに伝える', '急ぎの作業を引き継ぐ')
    ),
    toggle(
      'データの持ち出し',
      callout(
        '🔒',
        'red',
        p(
          '制作中のデータは、社外へ持ち出しません。必要なときは進行担当に相談します。'
        )
      )
    ),
    toggle(
      '席の使い方',
      bullets(
        '帰る前に、机の上を片づけます。',
        '共有の席は、使い終わったら画面を消します。'
      )
    )
  ),
  nmh(
    'meetings-page',
    '議事録',
    icons.speech,
    p('決まったことと、次にやることだけを書きます。'),
    linkedView('meetings', '新しい順')
  ),
  nmh(
    'staff-page',
    'スタッフリスト',
    icons.dividers,
    linkedView('staff', '勤務地ごと')
  ),
  nmh(
    'leaders',
    'リーダーのページ',
    icons.people,
    callout(
      '📌',
      'yellow',
      p('今月の目標: 確認待ちのタスクを、2日より長く置かない。')
    ),
    h2('毎週見るもの'),
    linkedView('projects', '年間の予定'),
    h2('打ち合わせ'),
    linkedView('meetings', 'リーダー定例')
  ),
  rkt(
    'rkt-meetings',
    'RKT スタジオ定例',
    icons.speech,
    linkedView('meetings', 'RKT スタジオ')
  ),
  rkt(
    'rkt-staff',
    'スタッフ',
    icons.people,
    linkedView('staff', 'RKT スタジオ')
  ),
  rkt(
    'rkt-wiki',
    'スタジオTips',
    icons.books,
    p('Tips・用語集から、スタジオの記事だけを出しています。'),
    linkedView('wiki', 'スタジオ')
  ),
  rkt(
    'rkt-manual',
    'RKT スタジオの手引き',
    icons.house,
    h2('朝と夜'),
    columns(
      [
        h3('最初に来た人'),
        steps('入り口を開ける', '暖房を入れる', '予約の表を見る'),
      ],
      [
        h3('最後に帰る人'),
        steps('窓を閉める', '暖房を切る', '入り口に鍵をかける'),
      ]
    ),
    h2('電話が鳴ったら'),
    p('名前と用件を聞いて、メモ帳に残してください。')
  ),
  rkt(
    'practice',
    '練習場所',
    icons.testTube,
    callout('🧪', 'yellow', p('何を試しても大丈夫なページです。')),
    todos(
      'このチェックを付けてみる',
      '新しい行を足してみる',
      '囲みの色を変えてみる'
    )
  ),
  rkt(
    'leader-meetings',
    'リーダー定例',
    icons.speech,
    linkedView('meetings', 'リーダー定例')
  ),
  rkt('cg-meetings', 'CG定例', icons.speech, linkedView('meetings', 'CG定例')),
  rkt('blog-page', 'ブログ', icons.newspaper, linkedView('blog', '新しい順')),
  rkt(
    'floor-map',
    'フロアマップ',
    icons.compass,
    columns(
      [h3('入り口側'), bullets('受付', '会議室', '給湯室')],
      [h3('窓側'), bullets('作業席 1〜12', '撮影ブース', '機材棚')]
    )
  ),
  rkt(
    'futsal',
    'フットサル',
    icons.sparkles,
    p('隔週の夕方、近くの体育館で活動しています。見学だけでも大丈夫です。'),
    linkedView('events', '部活')
  ),
  rkt(
    'board-games',
    'ボードゲーム',
    icons.sparkles,
    p('月に1回、会議室で遊びます。持ち込み歓迎です。'),
    h3('会議室に置いてあるもの'),
    bullets('カードゲーム 5種類', '協力型 2種類', '短時間で終わるもの 4種類')
  ),
  rkt(
    'photo',
    '写真',
    icons.sparkles,
    p('休日に集まって撮影しています。カメラは貸し出しできます。')
  ),
  rkt(
    'cooking',
    '料理',
    icons.sparkles,
    p('季節ごとに1回、持ち寄りで開催しています。'),
    todos('x 会場の予約', '参加人数の確認', '材料の買い出し')
  ),
  rkt(
    'memo',
    'メモ帳',
    icons.memo,
    p('だれでも自由に書いてください。'),
    bullets(
      '給湯室の電球が切れかけています（いつき）',
      '参考撮影の相手役を募集中（ひなた）'
    )
  ),
  rkt(
    'suggestions',
    '要望',
    icons.pin,
    p('気づいたことを書いてください。月に1回、定例で確認します。'),
    todos(
      'x 延長コードを増やしてほしい',
      '窓側の席を予約なしで使えるようにしたい'
    )
  ),
];
