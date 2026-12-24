import {
  bullets,
  callout,
  code,
  divider,
  h2,
  h3,
  linkedView,
  p,
  steps,
  todos,
  type BlockSpec,
} from './blocks';
import type { DatabaseSpec, RowSpec } from './builder';
import { icons } from './icons';
import { people } from './people';
import { tasks } from './tasks';

const projects: DatabaseSpec = {
  key: 'projects',
  name: 'プロジェクト',
  title: 'プロジェクト名',
  icon: icons.clapper,
  parent: 'nmh-top',
  fields: {
    状態: {
      type: 'select',
      options: { 準備中: 'gray', 制作中: 'blue', 納品済: 'green' },
    },
    分類: {
      type: 'select',
      options: {
        シリーズ: 'purple',
        長編: 'pink',
        短編: 'orange',
        社内: 'gray',
      },
    },
    進行担当: { type: 'collaborator' },
    開始: { type: 'date' },
    納品: { type: 'date' },
    進み具合: { type: 'number' },
  },
  views: [
    {
      name: '動いている作品',
      layout: 'gallery',
      show: ['状態', '分類', '進行担当', '納品'],
      filters: [
        { field: '状態', operator: 'is_in', value: ['準備中', '制作中'] },
        { field: '分類', operator: 'is_not_in', value: ['社内'] },
      ],
      sorts: ['納品'],
    },
    {
      name: '年間の予定',
      layout: 'table',
      timeline: { start: '開始', end: '納品', scale: 'month' },
      sorts: ['開始'],
    },
    { name: '一覧', layout: 'table', nameWidth: 220, sorts: ['-開始'] },
  ],
  rows: (
    [
      [
        'moon',
        'みかづき運送',
        '制作中',
        'シリーズ',
        'kakeru',
        -60,
        75,
        55,
        '月と地上のあいだで荷物を運ぶ、小さな運送屋の話です。',
      ],
      [
        'lighthouse',
        'からくり灯台',
        '制作中',
        '長編',
        'aoi',
        -40,
        130,
        30,
        '歯車で動く灯台と、そこを守る老人の話です。',
      ],
      [
        'dragon',
        '雨やどりの竜',
        '準備中',
        '短編',
        'izumi',
        -10,
        160,
        5,
        '雨の日にだけ現れる小さな竜と、傘を忘れた女の子の話です。',
      ],
      [
        'ponta',
        'ポン太のひみつ工房',
        '納品済',
        '短編',
        'sora',
        -110,
        -35,
        100,
        '発明好きのたぬきが、毎回かならず失敗する話です。',
      ],
      [
        'toolbox',
        '制作ツールの整備',
        '制作中',
        '社内',
        'minoru',
        -90,
        180,
        45,
        '手作業を減らすための道具を、少しずつ作っています。',
      ],
      [
        'training',
        '研修と採用',
        '制作中',
        '社内',
        'izumi',
        -20,
        100,
        35,
        '新しく入る人が、早く安心して働けるようにする取り組みです。',
      ],
    ] as const
  ).map(
    ([
      key,
      name,
      state,
      kind,
      person,
      start,
      end,
      progress,
      about,
    ]): RowSpec => ({
      key,
      name,
      values: {
        状態: state,
        分類: kind,
        進行担当: [person],
        開始: start,
        納品: end,
        進み具合: progress,
      },
      body: [
        callout('🎬', 'blue', p(about)),
        h2('大事にしていること'),
        bullets(
          '迷ったら、見る人に伝わるほうを選ぶ',
          '直しは早いうちに、小さく出す',
          '決まったことは、その日のうちに議事録へ書く'
        ),
        h2('このプロジェクトのタスク'),
        linkedView('tasks', `project:${key}`),
      ],
    })
  ),
};

const teams: DatabaseSpec = {
  key: 'teams',
  name: 'チーム',
  title: 'チーム名',
  icon: icons.people,
  parent: 'nmh-top',
  fields: {
    リーダー: { type: 'collaborator' },
    メンバー: { type: 'collaborator' },
    担当範囲: { type: 'text' },
  },
  views: [
    {
      name: 'チーム一覧',
      layout: 'gallery',
      show: ['リーダー', '担当範囲'],
    },
    { name: '表', layout: 'table' },
  ],
  rows: (
    [
      [
        'modeling',
        'モデリング',
        'aoi',
        ['ren'],
        'キャラ、背景、小物の形と質感',
      ],
      ['rigging', 'リギング', 'minoru', ['hikaru'], '動かす仕掛けと制作ツール'],
      ['animation', 'アニメーション', 'shizuku', ['kakeru'], 'カメラと芝居'],
      ['compositing', '仕上げ', 'sora', ['kodama'], '明かり、効果、画面の色'],
      [
        'rkt',
        'RKT スタジオ',
        'izumi',
        ['itsuki', 'hinata'],
        '制作全般と、スタジオの運営',
      ],
    ] as const
  ).map(
    ([key, name, leader, members, scope]): RowSpec => ({
      key,
      name,
      values: {
        リーダー: [leader],
        メンバー: [leader, ...members],
        担当範囲: scope,
      },
      body: [
        callout('👋', 'green', p(`${name}のページです。担当: ${scope}`)),
        h3('相談のしかた'),
        bullets(
          '急ぎの相談は、リーダーに直接声をかけてください。',
          '急がない相談は、週の打ち合わせの議題に足してください。'
        ),
        h3('今週の予定'),
        todos(
          'x 先週の残りを確認する',
          '確認待ちのタスクを見る',
          '来週の分担を決める'
        ),
      ],
    })
  ),
};

const roles: Record<string, [string, string, string, string]> = {
  tsumugi: ['プロデューサー', 'modeling', 'NMH スタジオ', '散歩と古い映画'],
  aoi: ['リーダー', 'modeling', 'NMH スタジオ', '粘土細工'],
  minoru: ['リーダー', 'rigging', 'NMH スタジオ', '自転車の整備'],
  shizuku: ['リーダー', 'animation', 'NMH スタジオ', 'ダンス'],
  kakeru: ['メンバー', 'animation', 'NMH スタジオ', 'ランニング'],
  hinata: ['メンバー', 'rkt', 'RKT スタジオ', '日なたで読書'],
  sora: ['リーダー', 'compositing', 'NMH スタジオ', '空の写真'],
  izumi: ['リーダー', 'rkt', 'RKT スタジオ', '喫茶店めぐり'],
  ren: ['メンバー', 'modeling', 'NMH スタジオ', '模型づくり'],
  hikaru: ['メンバー', 'rigging', 'NMH スタジオ', '星を見ること'],
  itsuki: ['メンバー', 'rkt', 'RKT スタジオ', '釣り'],
  kodama: ['メンバー', 'compositing', 'NMH スタジオ', 'パンを焼くこと'],
};
const staff: DatabaseSpec = {
  key: 'staff',
  name: 'スタッフリスト',
  title: '名前',
  icon: icons.dividers,
  parent: 'nmh-top',
  fields: {
    アカウント: { type: 'collaborator' },
    役割: {
      type: 'select',
      options: { プロデューサー: 'red', リーダー: 'yellow', メンバー: 'gray' },
    },
    所属: { type: 'relation', database: 'teams' },
    勤務地: {
      type: 'select',
      options: { 'NMH スタジオ': 'blue', 'RKT スタジオ': 'green' },
    },
    好きなこと: { type: 'text' },
  },
  views: [
    { name: '全員', layout: 'table', sorts: ['勤務地'] },
    {
      name: '勤務地ごと',
      layout: 'board',
      groupBy: '勤務地',
      show: ['役割', '所属'],
    },
    {
      name: 'RKT スタジオ',
      layout: 'gallery',
      show: ['役割', '好きなこと'],
      filters: [
        { field: '勤務地', operator: 'is_in', value: ['RKT スタジオ'] },
      ],
    },
  ],
  rows: people.map(({ key, name }): RowSpec => {
    const [role, team, place, likes] = roles[key]!;
    return {
      key,
      name,
      by: key,
      values: {
        アカウント: [key],
        役割: role,
        所属: [team],
        勤務地: place,
        好きなこと: likes,
      },
      body: [
        h3('ひとこと'),
        p(`好きなことは${likes}です。気軽に声をかけてください。`),
      ],
    };
  }),
};

type Meeting = [
  key: string,
  name: string,
  kind: string,
  day: number,
  attendees: string[],
  decided: string[],
  next: string[],
];
const cgMeetings: Meeting[] = [
  [
    'w1',
    'CG定例',
    'CG定例',
    -1,
    ['tsumugi', 'aoi', 'minoru', 'shizuku', 'sora', 'izumi'],
    [
      '「みかづき運送」c003は、落ちる荷物を3つに減らす',
      '確認待ちは2日以内に返す',
    ],
    ['荷物の並びを直す（あおい）', '確認する順番の表を作る（そら）'],
  ],
  [
    'w2',
    'CG定例',
    'CG定例',
    -8,
    ['tsumugi', 'aoi', 'minoru', 'shizuku', 'sora', 'izumi'],
    [
      '雲の倉庫は、手前だけ細かく作る',
      'RKT スタジオに仕上がり確認の部屋を用意する',
    ],
    ['倉庫の見本を2案出す（れん）', '部屋の候補を出す（いずみ）'],
  ],
  [
    'w3',
    'CG定例',
    'CG定例',
    -15,
    ['tsumugi', 'aoi', 'shizuku', 'sora'],
    ['カット番号は、作品ごとに10刻みで付ける'],
    ['付け直しの道具を考える（ひかる）'],
  ],
  [
    'l1',
    'リーダー定例',
    'リーダー定例',
    -2,
    ['tsumugi', 'aoi', 'minoru', 'shizuku', 'sora', 'izumi'],
    ['「からくり灯台」の人数を、来月から1人増やす', '面談は年明けに行う'],
    ['面談の候補日を送る（つむぎ）'],
  ],
  [
    'l2',
    'リーダー定例',
    'リーダー定例',
    -16,
    ['tsumugi', 'aoi', 'minoru', 'sora'],
    ['勉強会は月に1回、仕事の時間の中で行う'],
    ['最初の題材を決める（そら）'],
  ],
  [
    'm1',
    '「みかづき運送」演出打ち合わせ',
    '作品',
    -5,
    ['kakeru', 'shizuku', 'aoi'],
    [
      '坂道は、ロバの息づかいで重さを見せる',
      '夜の到着は、駅の明かりだけで照らす',
    ],
    ['息づかいの見本を作る（しずく）'],
  ],
  [
    'm2',
    '「からくり灯台」美術打ち合わせ',
    '作品',
    -9,
    ['aoi', 'ren', 'kodama'],
    ['歯車は、近くで回るものだけ形を作る'],
    ['遠くの歯車を絵で試す（こだま）'],
  ],
  [
    'm3',
    '「雨やどりの竜」最初の打ち合わせ',
    '作品',
    -7,
    ['izumi', 'hinata', 'tsumugi'],
    ['竜の大きさは、傘に入るくらいにする', '雨は3種類に分けて作る'],
    ['大きさの比較図を描く（ひなた）'],
  ],
  [
    'n1',
    'RKT スタジオ定例',
    'RKT スタジオ',
    -3,
    ['izumi', 'itsuki', 'hinata'],
    ['見学会は、午後の1回だけにする', '撮影ブースは、前の日までに予約する'],
    ['案内を作る（いずみ）', '予約の表を直す（いつき）'],
  ],
  [
    'n2',
    'RKT スタジオ定例',
    'RKT スタジオ',
    -10,
    ['izumi', 'itsuki', 'hinata'],
    ['機材を借りるときは、返す日も入力する'],
    ['機材の番号を貼り直す（ひなた）'],
  ],
];
const meetings: DatabaseSpec = {
  key: 'meetings',
  name: '議事録',
  title: '打ち合わせ',
  icon: icons.speech,
  parent: 'nmh-top',
  fields: {
    日付: { type: 'date' },
    種類: {
      type: 'select',
      options: {
        CG定例: 'blue',
        リーダー定例: 'purple',
        作品: 'pink',
        'RKT スタジオ': 'green',
      },
    },
    参加者: { type: 'collaborator' },
  },
  views: [
    { name: '新しい順', layout: 'table', nameWidth: 300, sorts: ['-日付'] },
    {
      name: '種類ごと',
      layout: 'board',
      groupBy: '種類',
      show: ['日付', '参加者'],
      sorts: ['-日付'],
    },
    ...['CG定例', 'リーダー定例', 'RKT スタジオ'].map((kind) => ({
      name: kind,
      layout: 'list' as const,
      show: ['日付', '参加者'],
      filters: [{ field: '種類', operator: 'is_in', value: [kind] }],
      sorts: ['-日付'],
    })),
  ],
  rows: cgMeetings.map(
    ([key, name, kind, day, attendees, decided, next]): RowSpec => ({
      key,
      name,
      by: attendees[attendees.length - 1],
      values: { 日付: day, 種類: kind, 参加者: attendees },
      body: [
        h2('決まったこと'),
        bullets(...decided),
        h2('次にやること'),
        todos(...next.map((item) => (day < -7 ? `x ${item}` : item))),
      ],
    })
  ),
};

type Article = [key: string, name: string, category: string, body: BlockSpec[]];
const article =
  (field: string, by: string[]) =>
  ([key, name, category, body]: Article, index: number): RowSpec => ({
    key,
    name,
    by: by[index % by.length],
    values: { [field]: category, 書いた人: [by[index % by.length]!] },
    body,
  });

const wiki: DatabaseSpec = {
  key: 'wiki',
  name: 'Tips・用語集',
  title: '記事',
  icon: icons.books,
  parent: 'nmh-top',
  fields: {
    分類: {
      type: 'select',
      options: {
        コツ: 'yellow',
        トラブル: 'red',
        用語: 'blue',
        スタジオ: 'green',
      },
    },
    書いた人: { type: 'collaborator' },
  },
  views: [
    { name: '一覧', layout: 'table', nameWidth: 340, sorts: ['分類'] },
    { name: '分類ごと', layout: 'board', groupBy: '分類', show: ['書いた人'] },
    {
      name: 'スタジオ',
      layout: 'list',
      show: ['書いた人'],
      filters: [{ field: '分類', operator: 'is_in', value: ['スタジオ'] }],
    },
  ],
  rows: (
    [
      [
        'slow-render',
        '書き出しが急に遅くなったとき',
        'トラブル',
        [
          callout(
            '⏱️',
            'yellow',
            p('まず、前の日と同じ設定で1枚だけ書き出して比べます。')
          ),
          h3('見る順番'),
          steps(
            '画像の大きさが変わっていないか',
            '光の数が増えていないか',
            '画面の外に重いものが残っていないか'
          ),
          h3('それでも遅いとき'),
          p('書き出しの記録を添えて、仕上げチームに相談してください。'),
        ],
      ],
      [
        'missing-texture',
        '質感がピンク色になる',
        'トラブル',
        [
          p('画像の置き場所が変わり、読み込めていないときに起きます。'),
          steps(
            '素材の一覧を開く',
            '見つからない画像を選ぶ',
            '新しい置き場所を指定する'
          ),
        ],
      ],
      [
        'crash',
        '保存の途中で止まったとき',
        'トラブル',
        [
          p('あわてて開き直さず、自動保存の置き場を先に見ます。'),
          code('text', '作品フォルダ\n  └ 自動保存\n      └ 今日の日付'),
          p('いちばん新しいファイルを、別の名前で写してから開きます。'),
        ],
      ],
      [
        'silhouette',
        'シルエットで見る習慣',
        'コツ',
        [
          p(
            '色を消して黒く塗りつぶしても、何をしているか伝わるポーズが良いポーズです。'
          ),
          bullets(
            '手が体に隠れていないか',
            '顔の向きが分かるか',
            '背景と重なっていないか'
          ),
        ],
      ],
      [
        'weight',
        '重さを出すには',
        'コツ',
        [
          p('重いものは、動き出すのも止まるのも遅くなります。'),
          bullets(
            '持ち上げる前に、体を沈める',
            '止まったあと、少しだけ揺り戻す',
            '足の幅を広げる'
          ),
        ],
      ],
      [
        'night',
        '夜の場面を暗くしすぎない',
        'コツ',
        [
          p('夜は暗さではなく、色と明かりの少なさで見せます。'),
          callout(
            '💡',
            'blue',
            p('明るい部屋の画面でも見えるか、必ず一度確かめてください。')
          ),
        ],
      ],
      [
        'naming',
        'ファイル名の付け方',
        'コツ',
        [
          p('作品、種類、名前、番号の順に並べます。'),
          code('text', 'moon_chara_mina_v012\nmoon_bg_station_v003'),
        ],
      ],
      [
        'cut',
        'カットとシーンの違い',
        '用語',
        [
          p(
            'カメラが切り替わるまでの1つながりがカット、同じ場所と時間のまとまりがシーンです。'
          ),
        ],
      ],
      [
        'rig',
        'リグとは',
        '用語',
        [p('キャラを動かすための仕掛けです。人形の糸にあたります。')],
      ],
      [
        'composite',
        'コンポジットとは',
        '用語',
        [p('別々に作った絵を重ねて、1枚の画面に仕上げる作業です。')],
      ],
      [
        'room',
        '会議室の予約のしかた',
        'スタジオ',
        [
          steps(
            '予定表で空きを見る',
            '使う時間と目的を書く',
            '使い終わったら、いすを戻す'
          ),
          p('30分より短い相談は、予約なしで窓ぎわの席を使ってください。'),
        ],
      ],
      [
        'printer',
        'プリンターにつながらないとき',
        'スタジオ',
        [
          steps(
            '本体の電源を入れ直す',
            'パソコンの一覧から選び直す',
            'それでも駄目なら、いつきさんに声をかける'
          ),
        ],
      ],
      [
        'weather',
        '天気の悪い日の通勤',
        'スタジオ',
        [
          bullets(
            '雨や風の強い日は、時間をずらして来てかまいません。',
            '貸し出しの傘は、入り口の右の棚にあります。',
            '帰りの電車は早めに確認してください。'
          ),
        ],
      ],
      [
        'guests',
        'お客さんが来るとき',
        'スタジオ',
        [
          todos(
            '来る人数と時間を予定表に書く',
            '入館の札を用意する',
            '見せてよい画面だけにする'
          ),
        ],
      ],
    ] satisfies Article[]
  ).map(
    article('分類', ['sora', 'aoi', 'minoru', 'shizuku', 'itsuki', 'izumi'])
  ),
};

const manuals: DatabaseSpec = {
  key: 'manuals',
  name: '手順書',
  title: '手順',
  icon: icons.notepad,
  parent: 'nmh-top',
  fields: {
    場面: {
      type: 'select',
      options: {
        入社: 'green',
        制作: 'blue',
        納品: 'purple',
        困ったとき: 'red',
      },
    },
    書いた人: { type: 'collaborator' },
  },
  views: [
    { name: '場面ごと', layout: 'board', groupBy: '場面', show: ['書いた人'] },
    { name: '一覧', layout: 'table', nameWidth: 320, sorts: ['場面'] },
    {
      name: '入社',
      layout: 'list',
      filters: [{ field: '場面', operator: 'is_in', value: ['入社'] }],
    },
  ],
  rows: (
    [
      [
        'first-day',
        '初日にやること',
        '入社',
        [
          todos(
            '席と機材を確認する',
            'アカウントに入れるか試す',
            'チームの人と顔合わせをする',
            '困ったときの連絡先を控える'
          ),
        ],
      ],
      [
        'first-week',
        '最初の1週間の過ごし方',
        '入社',
        [
          bullets(
            '1〜2日目: 道具とフォルダの場所を知る',
            '3〜4日目: 小さな作例を作る',
            '5日目: 作例を見せて、感想をもらう'
          ),
        ],
      ],
      [
        'start-cut',
        'カットを始める前に',
        '制作',
        [
          steps(
            '絵コンテと、前後のカットを見る',
            '分からない点を進行担当に聞く',
            'タスクを「作業中」に変える'
          ),
        ],
      ],
      [
        'review',
        '確認に出すとき',
        '制作',
        [
          steps(
            '自分で3回通して見る',
            '見てほしい所を1つ書く',
            'タスクを「確認待ち」に変える'
          ),
          callout(
            '💬',
            'gray',
            p('見る人も「どこが良かったか」を1つ書いて返します。')
          ),
        ],
      ],
      [
        'handover',
        '作業を引き継ぐとき',
        '制作',
        [
          h3('書くこと'),
          bullets('どこまで終わったか', '次に何をするか', '迷っていること'),
          divider(),
          p('5分でよいので、画面を見ながら話す時間を取ってください。'),
        ],
      ],
      [
        'delivery',
        '納品前の確認',
        '納品',
        [
          todos(
            '画面の大きさが合っている',
            '最初と最後のコマが欠けていない',
            '音とずれていない',
            'ファイル名が決まりどおり'
          ),
        ],
      ],
      [
        'archive',
        '終わった作品の片づけ',
        '納品',
        [
          steps(
            '使った素材の一覧を残す',
            '途中のファイルを消す前に、進行担当に確認する',
            'プロジェクトを「納品済」に変える'
          ),
        ],
      ],
      [
        'trouble',
        '機材が動かないとき',
        '困ったとき',
        [
          steps(
            '電源とケーブルを見る',
            '隣の席の機材で試す',
            '機材の番号を添えて連絡する'
          ),
        ],
      ],
    ] satisfies Article[]
  ).map(article('場面', ['izumi', 'kakeru', 'sora', 'aoi'])),
};

const toolList: DatabaseSpec = {
  key: 'tools',
  name: 'ツール',
  title: 'ツール名',
  icon: icons.tools,
  parent: 'nmh-top',
  fields: {
    状態: {
      type: 'select',
      options: { 公開中: 'green', お試し: 'yellow', 開発中: 'blue' },
    },
    作った人: { type: 'collaborator' },
    説明: { type: 'text' },
    版: { type: 'text' },
  },
  views: [
    { name: '一覧', layout: 'table', nameWidth: 200, sorts: ['状態'] },
    { name: 'カード', layout: 'gallery', show: ['状態', '説明'] },
  ],
  rows: (
    [
      [
        'launcher',
        'まとめて起動',
        '公開中',
        'minoru',
        '作品を選ぶと、必要なソフトを正しい版で開きます。',
        '3.2',
      ],
      [
        'renamer',
        '名前そろえ',
        '公開中',
        'hikaru',
        'ファイル名を決まりどおりに直します。',
        '1.8',
      ],
      [
        'queue',
        '書き出しの番台',
        '公開中',
        'minoru',
        '書き出しの順番と、残り時間の目安を見せます。',
        '2.0',
      ],
      [
        'checker',
        '納品チェッカー',
        'お試し',
        'sora',
        '画面の大きさとコマの抜けを調べます。',
        '0.9',
      ],
      [
        'poser',
        'ポーズ帳',
        'お試し',
        'shizuku',
        'よく使うポーズを保存して、呼び出せます。',
        '0.5',
      ],
      [
        'renumber',
        'カット番号の付け直し',
        '開発中',
        'hikaru',
        '番号の変更を、変更前と並べて確かめられます。',
        '0.1',
      ],
    ] as const
  ).map(
    ([key, name, state, person, about, version]): RowSpec => ({
      key,
      name,
      by: person,
      values: { 状態: state, 作った人: [person], 説明: about, 版: version },
      body: [
        p(about),
        h3('使い方'),
        steps(
          '「まとめて起動」から開く',
          '作品を選ぶ',
          '画面の案内に沿って進める'
        ),
        h3('変更の記録'),
        bullets(`${version}: 動作を軽くし、文言を分かりやすくしました。`),
      ],
    })
  ),
};

const events: DatabaseSpec = {
  key: 'events',
  name: 'イベント',
  title: 'イベント名',
  icon: icons.calendar,
  parent: 'rkt-top',
  fields: {
    日付: { type: 'date' },
    種類: {
      type: 'select',
      options: { 勉強会: 'blue', 部活: 'pink', 行事: 'yellow' },
    },
    世話役: { type: 'collaborator' },
    参加自由: { type: 'boolean' },
  },
  views: [
    { name: 'カレンダー', layout: 'calendar', groupBy: '日付', show: ['種類'] },
    { name: 'これから', layout: 'table', nameWidth: 240, sorts: ['日付'] },
    {
      name: '部活',
      layout: 'list',
      show: ['日付', '世話役'],
      filters: [{ field: '種類', operator: 'is_in', value: ['部活'] }],
      sorts: ['日付'],
    },
  ],
  rows: (
    [
      [
        'light',
        'ライティング勉強会',
        8,
        '勉強会',
        'sora',
        true,
        '同じ部屋を、3通りの明かりで見比べます。',
      ],
      [
        'tour',
        '見学会',
        13,
        '行事',
        'izumi',
        false,
        '学生さんに、制作の流れを見てもらいます。',
      ],
      [
        'futsal',
        'フットサル',
        2,
        '部活',
        'hinata',
        true,
        '体育館で2時間。初心者歓迎です。',
      ],
      [
        'games',
        'ボードゲーム会',
        6,
        '部活',
        'itsuki',
        true,
        '会議室で19時からです。',
      ],
      [
        'photo',
        '写真部の撮影会',
        10,
        '部活',
        'kodama',
        true,
        '駅前に集合して、川沿いを歩きます。',
      ],
      [
        'cooking',
        '料理部の持ち寄り会',
        17,
        '部活',
        'itsuki',
        true,
        '1人1品、持ち寄りです。',
      ],
      [
        'clean',
        'みんなで片づけ',
        1,
        '行事',
        'itsuki',
        true,
        '自分の席と、共有の棚を片づけます。',
      ],
      [
        'pose',
        'ポーズの勉強会',
        -6,
        '勉強会',
        'shizuku',
        true,
        '重さの伝わるポーズを、全員で1つずつ作りました。',
      ],
    ] as const
  ).map(
    ([key, name, day, kind, person, open, about]): RowSpec => ({
      key,
      name,
      by: person,
      values: { 日付: day, 種類: kind, 世話役: [person], 参加自由: open },
      body: [p(about), h3('持ち物'), bullets('飲み物', '書くもの')],
    })
  ),
};

const booths: DatabaseSpec = {
  key: 'booths',
  name: '撮影ブースの予約',
  title: '使いみち',
  icon: icons.clapper,
  parent: 'rkt-top',
  fields: {
    日付: { type: 'date' },
    時間帯: {
      type: 'multi_select',
      options: { 朝: 'yellow', 昼: 'orange', 夕方: 'purple' },
    },
    使う人: { type: 'collaborator' },
    片づけ済み: { type: 'boolean' },
  },
  views: [{ name: 'これから', layout: 'table', sorts: ['日付'] }],
  rows: (
    [
      ['cart', '荷車を引く動きの撮影', 'hinata', -2, ['昼', '夕方'], true],
      ['umbrella', '傘を開くところの撮影', 'izumi', 1, ['朝'], false],
      ['cloth', '布の揺れの見本', 'hinata', 4, ['昼'], false],
      ['lens', '光の筋のテスト', 'itsuki', 7, ['夕方'], false],
      ['tour', '見学会の実演', 'izumi', 13, ['昼'], false],
    ] as const
  ).map(
    ([key, name, person, day, slots, done]): RowSpec => ({
      key,
      name,
      values: {
        日付: day,
        時間帯: [...slots],
        使う人: [person],
        片づけ済み: done,
      },
    })
  ),
};

const lockers: DatabaseSpec = {
  key: 'equipment',
  name: '貸し出し機材',
  title: '機材',
  icon: icons.wrench,
  parent: 'rkt-top',
  fields: {
    状態: {
      type: 'select',
      options: { 棚にある: 'green', 貸し出し中: 'yellow', 修理中: 'red' },
    },
    借りている人: { type: 'collaborator' },
    返す日: { type: 'date' },
  },
  views: [
    { name: '一覧', layout: 'table', sorts: ['状態'] },
    {
      name: '状態ごと',
      layout: 'board',
      groupBy: '状態',
      show: ['借りている人', '返す日'],
    },
  ],
  rows: [
    {
      key: 'tablet',
      name: '液晶タブレット（予備）',
      values: { 状態: '棚にある' },
    },
    {
      key: 'camera',
      name: '参考撮影用カメラ',
      values: { 状態: '貸し出し中', 借りている人: ['hinata'], 返す日: 4 },
    },
    {
      key: 'tripod',
      name: '三脚',
      values: { 状態: '貸し出し中', 借りている人: ['hinata'], 返す日: 4 },
    },
    { key: 'projector', name: 'プロジェクター', values: { 状態: '棚にある' } },
    { key: 'headphone', name: 'ヘッドホン', values: { 状態: '修理中' } },
    { key: 'drive', name: '持ち運び用ディスク', values: { 状態: '棚にある' } },
  ],
};

const blog: DatabaseSpec = {
  key: 'blog',
  name: 'スタジオブログ',
  title: '題',
  icon: icons.newspaper,
  parent: 'rkt-top',
  fields: {
    日付: { type: 'date' },
    話題: {
      type: 'select',
      options: { 制作: 'blue', 日常: 'orange', 部活: 'pink' },
    },
    書いた人: { type: 'collaborator' },
  },
  views: [
    {
      name: '新しい順',
      layout: 'gallery',
      show: ['日付', '話題', '書いた人'],
      sorts: ['-日付'],
    },
    { name: '表', layout: 'table', sorts: ['-日付'] },
  ],
  rows: (
    [
      [
        'new-shelf',
        '新しい棚が届きました',
        -4,
        '日常',
        'itsuki',
        '模型と粘土を並べられる、背の高い棚です。空いている段は自由に使えます。',
        'いちばん上の段は、踏み台を使ってください。',
      ],
      [
        'donkey',
        'ロバの歩き方を調べに行く',
        -9,
        '制作',
        'hinata',
        '近くの牧場で、荷物を背負ったロバを見せてもらいました。',
        '耳の動きが思ったより多く、さっそく見本に足しています。',
      ],
      [
        'shelf',
        '撮影ブースの照明を替えました',
        -14,
        '日常',
        'izumi',
        '前より明るくなり、影も出にくくなりました。',
        '使い方は、ブースの壁に貼ってあります。',
      ],
      [
        'futsal',
        'フットサル部、初の練習試合',
        -20,
        '部活',
        'hinata',
        '2対5で負けましたが、最後まで走り切りました。',
        '次の試合は来月です。',
      ],
      [
        'light',
        '夜の停車場ができるまで',
        -27,
        '制作',
        'izumi',
        '最初の案は暗すぎて、駅長の顔が見えませんでした。',
        '明かりを1つ足す代わりに、壁を少し明るくしています。',
      ],
    ] as const
  ).map(
    ([key, name, day, topic, person, first, second]): RowSpec => ({
      key,
      name,
      by: person,
      values: { 日付: day, 話題: topic, 書いた人: [person] },
      body: [p(first), p(second)],
    })
  ),
};

export const databases: DatabaseSpec[] = [
  projects,
  teams,
  staff,
  tasks,
  meetings,
  wiki,
  manuals,
  toolList,
  events,
  booths,
  lockers,
  blog,
];
