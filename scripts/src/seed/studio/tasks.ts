import { bullets, h3, p, todos } from './blocks';
import type { DatabaseSpec, RowSpec } from './builder';
import { icons } from './icons';

type Step = {
  name: string;
  team: string;
  days: number;
  people: string[];
  goal: string;
  checks: string[];
};

const modeling: Step = {
  name: 'モデリング',
  team: 'modeling',
  days: 8,
  people: ['aoi', 'ren'],
  goal: '設定画の印象を保ったまま、動かせる形に起こします。',
  checks: ['設定画と並べて見比べる', '不要な頂点を消す', '名前の付け方を直す'],
};
const texture: Step = {
  name: 'テクスチャ',
  team: 'modeling',
  days: 5,
  people: ['ren', 'aoi'],
  goal: '色見本に合わせて質感を付けます。',
  checks: ['色見本と並べて見る', '暗い場面でも見えるか確かめる'],
};
const rigging: Step = {
  name: 'リギング',
  team: 'rigging',
  days: 6,
  people: ['minoru', 'hikaru'],
  goal: 'アニメーターが迷わず動かせる仕掛けを入れます。',
  checks: ['大きく曲げても破綻しない', '操作の説明を書く'],
};
const checking: Step = {
  name: '動作確認',
  team: 'animation',
  days: 3,
  people: ['shizuku'],
  goal: '短い芝居を付けて、本番で困る点を先に見つけます。',
  checks: ['歩きと振り向きを試す', '気になった点をリギングへ返す'],
};
const lighting: Step = {
  name: 'ライティング',
  team: 'compositing',
  days: 4,
  people: ['sora', 'kodama'],
  goal: '昼と夜の基本の明かりを決めます。',
  checks: ['昼と夜の両方を書き出す', 'キャラを置いて見る'],
};
const layout: Step = {
  name: 'レイアウト',
  team: 'animation',
  days: 4,
  people: ['kakeru', 'shizuku'],
  goal: '絵コンテの意図を、カメラと立ち位置に置き換えます。',
  checks: ['前後のカットとつないで見る', '画面の外に物が無いか見る'],
};
const animation: Step = {
  name: 'アニメーション',
  team: 'animation',
  days: 8,
  people: ['shizuku', 'kakeru', 'hinata'],
  goal: '芝居の要点を先に決めてから、間を詰めます。',
  checks: ['要点のポーズで一度見せる', '足の滑りを直す'],
};
const effects: Step = {
  name: 'エフェクト',
  team: 'compositing',
  days: 5,
  people: ['kodama', 'sora'],
  goal: '画面の主役を邪魔しない強さで効果を足します。',
  checks: ['効果なしの絵と比べる', '書き出しの時間を記録する'],
};
const compositing: Step = {
  name: 'コンポジット',
  team: 'compositing',
  days: 4,
  people: ['sora'],
  goal: '素材を重ねて、画面全体の色と明るさをそろえます。',
  checks: ['前後のカットと色を比べる', '納品の形式で書き出す'],
};

const work = {
  キャラ: [modeling, texture, rigging, checking],
  背景: [modeling, texture, lighting],
  カット: [layout, animation, effects, compositing],
};

type Asset = [
  kind: keyof typeof work,
  name: string,
  /** The day its first step starts, counted from today. */
  start: number,
];

const assets: Record<string, Asset[]> = {
  moon: [
    ['キャラ', '配達員ミナ', -48],
    ['キャラ', '荷車のロバ', -36],
    ['キャラ', '月の駅長', -14],
    ['背景', '三日月の停車場', -40],
    ['背景', '雲の倉庫', -9],
    ['カット', 'c001 朝の出発', -30],
    ['カット', 'c002 坂道', -17],
    ['カット', 'c003 荷物が落ちる', -6],
    ['カット', 'c004 夜の到着', 5],
  ],
  lighthouse: [
    ['キャラ', '灯台守のトキ', -33],
    ['キャラ', 'ぜんまい鳥', -11],
    ['背景', '歯車の階段', -20],
    ['背景', '嵐の海', 3],
    ['カット', 'c010 明かりがともる', -13],
    ['カット', 'c011 鳥が飛ぶ', 2],
    ['カット', 'c012 嵐の夜', 12],
  ],
  dragon: [
    ['キャラ', '小さな竜', -4],
    ['キャラ', '傘の女の子', 7],
    ['背景', '雨のバス停', 4],
  ],
  ponta: [
    ['キャラ', 'ポン太', -98],
    ['背景', 'ひみつ工房', -92],
    ['カット', 'c001 工房の朝', -80],
    ['カット', 'c002 発明する', -73],
    ['カット', 'c003 大失敗', -66],
  ],
};

const statusOn = (start: number, end: number) => {
  if (end < -4) return '完了';
  if (end < 0) return '確認待ち';
  return start <= 0 ? '作業中' : '未着手';
};

const priorityOn = (end: number, status: string) => {
  if (status === '完了') return '低';
  if (end <= 5) return '高';
  return end <= 14 ? '中' : '低';
};

const production = Object.entries(assets).flatMap(([project, list]) =>
  list.flatMap(([kind, name, first], position) => {
    let start = first;
    return work[kind].map((step, index): RowSpec => {
      const end = start + step.days;
      // One waiting task keeps the board from looking too tidy.
      const held = project === 'lighthouse' && index === 1 && position === 5;
      const status = held ? '保留' : statusOn(start, end);
      const person = step.people[position % step.people.length]!;
      const done = status === '完了' || status === '確認待ち';
      const row: RowSpec = {
        key: `${project}-${position}-${index}`,
        name: `${name} ${step.name}`,
        by: person,
        values: {
          ステータス: status,
          担当: [person],
          優先度: priorityOn(end, status),
          種類: kind,
          プロジェクト: [project],
          チーム: [step.team],
          開始日: start,
          締切: end,
          見積日数: step.days,
        },
        body: [
          h3('目的'),
          p(step.goal),
          h3('確認すること'),
          todos(...step.checks.map((check) => (done ? `x ${check}` : check))),
          ...(held
            ? [
                h3('保留の理由'),
                p('鳥の羽の動きを変える相談が終わってから再開します。'),
              ]
            : []),
        ],
      };
      start = end + 1;
      return row;
    });
  })
);

type Chore = [
  name: string,
  project: string,
  team: string,
  person: string,
  start: number,
  end: number,
  notes: string[],
];
const chores: Chore[] = [
  [
    '書き出しの待ち行列を見やすくする',
    'toolbox',
    'rigging',
    'minoru',
    -8,
    4,
    ['待っている件数を一番上に出す', '止まったものは赤で示す'],
  ],
  [
    '素材の置き場の名前をそろえる',
    'toolbox',
    'modeling',
    'aoi',
    -15,
    -6,
    ['作品名、種類、名前の順にする', '古い置き場は読むだけにする'],
  ],
  [
    'カット番号の付け直しツール',
    'toolbox',
    'rigging',
    'hikaru',
    2,
    10,
    ['変更前と変更後を並べて見せる', '実行の前に確認を出す'],
  ],
  [
    '新人向けの最初の1週間を見直す',
    'training',
    'rkt',
    'izumi',
    -5,
    3,
    ['初日は機材とアカウントだけにする', '3日目に小さな作例を1つ仕上げる'],
  ],
  [
    'ライティング勉強会の準備',
    'training',
    'compositing',
    'sora',
    1,
    8,
    ['同じ部屋を3通りの明かりで見せる', '作例の配布場所を決める'],
  ],
  [
    'RKT スタジオの機材の棚卸し',
    'toolbox',
    'rkt',
    'itsuki',
    -3,
    2,
    ['番号のラベルを貼り直す', '貸し出し中のものを書き出す'],
  ],
  [
    '会議室のモニターを交換する',
    'toolbox',
    'rkt',
    'itsuki',
    3,
    6,
    ['今のモニターは予備に回す'],
  ],
  [
    '見学会の案内を作る',
    'training',
    'rkt',
    'izumi',
    -2,
    5,
    ['見学の順路を1枚にまとめる', '撮影できる場所を明記する'],
  ],
  [
    '仕上がり見本の部屋を整える',
    'moon',
    'rkt',
    'hinata',
    -4,
    1,
    ['明るさをそろえる', '席を2つ増やす'],
  ],
  [
    '荷車の揺れの見本を作る',
    'moon',
    'rkt',
    'hinata',
    0,
    7,
    ['空荷と満載の2通りを作る'],
  ],
  [
    '灯台の回る光の実験',
    'lighthouse',
    'compositing',
    'kodama',
    -7,
    -1,
    ['霧の濃さを3段階で比べる', '一番軽い方法を選ぶ'],
  ],
  [
    '来期の制作計画をまとめる',
    'dragon',
    'modeling',
    'tsumugi',
    -3,
    6,
    ['人数と期間の見込みを出す', '足りない機材を書き出す'],
  ],
  [
    '各チームとの面談',
    'training',
    'rkt',
    'tsumugi',
    1,
    12,
    ['1人30分を目安にする', '困りごとを先に聞く'],
  ],
  [
    '仕上がり確認会の日程を決める',
    'moon',
    'compositing',
    'tsumugi',
    -6,
    -1,
    ['候補の日を3つ出す'],
  ],
  [
    '週末の書き出し予約の決まりを書く',
    'toolbox',
    'compositing',
    'sora',
    4,
    9,
    ['金曜の夕方に件数を確認する'],
  ],
];
const extra = chores.map(
  ([name, project, team, person, start, end, notes], index): RowSpec => {
    const status = statusOn(start, end);
    return {
      key: `extra-${index}`,
      name,
      by: person,
      values: {
        ステータス: status,
        担当: [person],
        優先度: priorityOn(end, status),
        種類: 'その他',
        プロジェクト: [project],
        チーム: [team],
        開始日: start,
        締切: end,
        見積日数: end - start,
      },
      body: [h3('メモ'), bullets(...notes)],
    };
  }
);

const rktTasks = ['izumi', 'itsuki', 'hinata'];
const active = {
  field: 'ステータス',
  operator: 'is_not_in',
  value: ['完了'],
};

const projectKeys = [...Object.keys(assets), 'toolbox', 'training'];

export const tasks: DatabaseSpec = {
  key: 'tasks',
  name: 'タスク',
  title: 'タスク名',
  icon: icons.pin,
  parent: 'nmh-top',
  fields: {
    ステータス: {
      type: 'select',
      options: {
        未着手: 'gray',
        作業中: 'blue',
        確認待ち: 'yellow',
        保留: 'orange',
        完了: 'green',
      },
    },
    担当: { type: 'collaborator' },
    優先度: {
      type: 'select',
      options: { 高: 'red', 中: 'yellow', 低: 'gray' },
    },
    締切: { type: 'date' },
    開始日: { type: 'date' },
    プロジェクト: { type: 'relation', database: 'projects' },
    チーム: { type: 'relation', database: 'teams' },
    種類: {
      type: 'select',
      options: {
        キャラ: 'pink',
        背景: 'green',
        カット: 'purple',
        その他: 'gray',
      },
    },
    見積日数: { type: 'number' },
  },
  views: [
    {
      name: '進行中',
      layout: 'table',
      nameWidth: 280,
      show: ['ステータス', '担当', '優先度', '締切', 'プロジェクト', 'チーム'],
      filters: [active],
      sorts: ['締切'],
    },
    {
      name: '急ぎ',
      layout: 'board',
      groupBy: 'ステータス',
      show: ['担当', '締切'],
      filters: [{ field: '優先度', operator: 'is_in', value: ['高'] }, active],
      sorts: ['締切'],
    },
    {
      name: 'スケジュール',
      layout: 'table',
      nameWidth: 260,
      timeline: { start: '開始日', end: '締切', scale: 'week' },
      filters: [active],
      sorts: ['開始日'],
    },
    {
      name: '締切カレンダー',
      layout: 'calendar',
      groupBy: '締切',
      show: ['ステータス', '担当'],
    },
    {
      name: '自分のタスク',
      layout: 'list',
      show: ['ステータス', '優先度', '締切'],
      filters: [{ field: '担当', operator: 'is_me' }, active],
      sorts: ['締切'],
    },
    {
      name: 'RKT スタジオ',
      layout: 'table',
      nameWidth: 280,
      show: ['ステータス', '担当', '締切'],
      filters: [{ field: '担当', operator: 'is_in', value: rktTasks }, active],
      sorts: ['締切'],
    },
    { name: 'すべて', layout: 'table', nameWidth: 280, sorts: ['-締切'] },
    ...projectKeys.map((project) => ({
      name: `project:${project}`,
      label: 'このプロジェクト',
      layout: 'table' as const,
      inline: true,
      nameWidth: 260,
      timeline: { start: '開始日', end: '締切', scale: 'week' as const },
      filters: [{ field: 'プロジェクト', operator: 'is_in', value: [project] }],
      sorts: ['開始日'],
    })),
  ],
  rows: [...production, ...extra],
};
