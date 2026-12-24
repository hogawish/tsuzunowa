// Dates that can be written from the @ menu. Each word stands for exactly one
// date, worked out here from the clock of the device, and is written as text.

export interface DateSuggestion {
  key: string;
  name: string;
  hasTime: boolean;
  getText: (now: Date) => string;
  // What the menu shows next to the name.
  getPreview: (now: Date) => string;
}

type Shift = { days?: number; months?: number };

const shift = (now: Date, { days = 0, months = 0 }: Shift): Date => {
  const year = now.getFullYear();
  const month = now.getMonth() + months;
  // January 31 plus one month is the last day of February.
  const lastDay = new Date(year, month + 1, 0).getDate();
  const day = months ? Math.min(now.getDate(), lastDay) : now.getDate();
  return new Date(year, month, day + days);
};

// The same as a date field of a database shows.
const formatDay = (date: Date) => date.toLocaleDateString();
const formatTime = (date: Date) =>
  date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const daySuggestion = (
  key: string,
  name: string,
  getDate: (now: Date) => Date
): DateSuggestion => ({
  key,
  name,
  hasTime: false,
  getText: (now) => formatDay(getDate(now)),
  getPreview: (now) => {
    const date = getDate(now);
    const weekday = date.toLocaleDateString([], { weekday: 'long' });
    return `${formatDay(date)} · ${weekday}`;
  },
});

const timeSuggestion = (
  key: string,
  name: string,
  getText: (now: Date) => string
): DateSuggestion => ({
  key,
  name,
  hasTime: true,
  getText,
  getPreview: getText,
});

const weekday = (index: number, name: string) =>
  daySuggestion(name.toLowerCase(), name, (now) =>
    shift(now, { days: (index - now.getDay() + 7) % 7 || 7 })
  );

const words: { suggestion: DateSuggestion; keywords: string[] }[] = [
  {
    suggestion: daySuggestion('today', 'Today', (now) => shift(now, {})),
    keywords: ['today', '今日', 'きょう', '本日'],
  },
  {
    suggestion: daySuggestion('tomorrow', 'Tomorrow', (now) =>
      shift(now, { days: 1 })
    ),
    keywords: ['tomorrow', '明日', 'あした'],
  },
  {
    suggestion: daySuggestion('yesterday', 'Yesterday', (now) =>
      shift(now, { days: -1 })
    ),
    keywords: ['yesterday', '昨日', 'きのう'],
  },
  {
    suggestion: timeSuggestion(
      'now',
      'Now',
      (now) => `${formatDay(now)} ${formatTime(now)}`
    ),
    keywords: ['now', '今', 'いま', '現在'],
  },
  {
    suggestion: timeSuggestion('time', 'Current time', formatTime),
    keywords: ['time', '時刻'],
  },
  {
    suggestion: daySuggestion('in-two-days', 'Day after tomorrow', (now) =>
      shift(now, { days: 2 })
    ),
    keywords: ['dayaftertomorrow', '明後日', 'あさって'],
  },
  {
    suggestion: daySuggestion('two-days-ago', 'Day before yesterday', (now) =>
      shift(now, { days: -2 })
    ),
    keywords: ['daybeforeyesterday', '一昨日', 'おととい'],
  },
  {
    suggestion: daySuggestion('in-a-week', 'In a week', (now) =>
      shift(now, { days: 7 })
    ),
    keywords: ['nextweek', '来週'],
  },
  {
    suggestion: daySuggestion('a-week-ago', 'A week ago', (now) =>
      shift(now, { days: -7 })
    ),
    keywords: ['lastweek', '先週'],
  },
  {
    suggestion: daySuggestion('in-a-month', 'In a month', (now) =>
      shift(now, { months: 1 })
    ),
    keywords: ['nextmonth', '来月'],
  },
  {
    suggestion: daySuggestion('a-month-ago', 'A month ago', (now) =>
      shift(now, { months: -1 })
    ),
    keywords: ['lastmonth', '先月'],
  },
  {
    suggestion: daySuggestion(
      'month-start',
      'Start of this month',
      (now) => new Date(now.getFullYear(), now.getMonth(), 1)
    ),
    keywords: ['monthstart', '月初'],
  },
  {
    suggestion: daySuggestion(
      'month-end',
      'End of this month',
      (now) => new Date(now.getFullYear(), now.getMonth() + 1, 0)
    ),
    keywords: ['monthend', '月末'],
  },
  { suggestion: weekday(1, 'Monday'), keywords: ['monday', '月曜日'] },
  { suggestion: weekday(2, 'Tuesday'), keywords: ['tuesday', '火曜日'] },
  { suggestion: weekday(3, 'Wednesday'), keywords: ['wednesday', '水曜日'] },
  { suggestion: weekday(4, 'Thursday'), keywords: ['thursday', '木曜日'] },
  { suggestion: weekday(5, 'Friday'), keywords: ['friday', '金曜日'] },
  { suggestion: weekday(6, 'Saturday'), keywords: ['saturday', '土曜日'] },
  { suggestion: weekday(0, 'Sunday'), keywords: ['sunday', '日曜日'] },
];

const everyday = words.slice(0, 4).map(({ suggestion }) => suggestion);

// "+3", "-2w", "+1m", "3日後", "2週間前", "1か月後"
const readShift = (query: string): Shift | null => {
  const signed = /^([+-])(\d{1,3})([dwm]?)$/.exec(query);
  const written = /^(\d{1,3})(日|週間|[かヶケヵカ]月)(後|前)$/.exec(query);
  if (!signed && !written) return null;

  const count = Number(signed ? signed[2] : written![1]);
  const amount = signed?.[1] === '-' || written?.[3] === '前' ? -count : count;
  const unit = signed?.[3] || written?.[2] || 'd';
  if (unit === 'w' || unit === '週間') return { days: amount * 7 };
  if (unit === 'd' || unit === '日') return { days: amount };
  return { months: amount };
};

const describeShift = ({ days, months }: Shift): string => {
  const amount = days ?? months ?? 0;
  const count = Math.abs(amount);
  const unit = `${days === undefined ? 'month' : 'day'}${count === 1 ? '' : 's'}`;
  return amount < 0 ? `${count} ${unit} ago` : `In ${count} ${unit}`;
};

// "1/13" and "1月13日" are in the current year, "2027-01-13" and
// "2027年1月13日" say theirs.
const readWrittenDate = (query: string, now: Date): Date | null => {
  const match =
    /^(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})$/.exec(query) ??
    /^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日$/.exec(query);
  if (!match) return null;

  const year = match[1] ? Number(match[1]) : now.getFullYear();
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(year, month, day);
  // February 30 would otherwise become a day in March.
  return date.getFullYear() === year &&
    date.getMonth() === month &&
    date.getDate() === day
    ? date
    : null;
};

export const findDateSuggestions = (
  query: string,
  now: Date
): DateSuggestion[] => {
  // Full-width letters and digits are read like the plain ones.
  const text = query.normalize('NFKC').toLowerCase();
  if (!text) return everyday;

  const offset = readShift(text);
  if (offset) {
    return [
      daySuggestion('shift', describeShift(offset), (at) => shift(at, offset)),
    ];
  }

  const written = readWrittenDate(text, now);
  if (written) return [daySuggestion('written', 'Date', () => written)];

  const matches = words.filter(({ keywords }) =>
    keywords.some((keyword) => keyword.startsWith(text))
  );
  const isExact = ({ keywords }: (typeof words)[number]) =>
    keywords.includes(text);
  return [
    ...matches.filter(isExact),
    ...matches.filter((match) => !isExact(match)),
  ].map(({ suggestion }) => suggestion);
};
