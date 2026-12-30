/*
 * The calculator behind formula fields: one row in, one value out. It knows
 * nothing of fields, databases or people, so that another calculator can take
 * its place. Only the server runs formulas. Devices parse them, to say what is
 * wrong with one before it is saved.
 */

export const formulaErrors = {
  syntax: 'The formula cannot be read',
  function: 'Unknown function',
  field: 'A field is missing or cannot be used',
  type: 'Wrong kind of value',
  zero: 'Division by zero',
  number: 'Number out of range',
  cycle: 'The formula depends on itself',
  unconverted: 'Value not converted',
} as const;

export type FormulaErrorCode = keyof typeof formulaErrors;

export class FormulaError extends Error {
  constructor(
    public readonly code: FormulaErrorCode,
    /** What the formula says there, for the person writing it. */
    public readonly detail = ''
  ) {
    super(formulaErrors[code]);
  }
}

const fail = (code: FormulaErrorCode, detail?: string): never => {
  throw new FormulaError(code, detail);
};

const DAY_MS = 86_400_000;
const FIRST_DAY = Date.UTC(1000, 0, 1) / DAY_MS;
const LAST_DAY = Date.UTC(9999, 11, 31) / DAY_MS;

/** A day without a time, or a date field that is empty. */
export class FormulaDate {
  constructor(public readonly day: number | null) {
    if (day !== null && !(day >= FIRST_DAY && day <= LAST_DAY)) fail('number');
  }

  /** Date fields hold midnight in UTC, whatever the time zone of the reader. */
  static read(text: string | null) {
    const time = text ? Date.parse(text) : NaN;
    return new FormulaDate(
      Number.isNaN(time) ? null : Math.floor(time / DAY_MS)
    );
  }

  toString() {
    return this.day === null
      ? ''
      : new Date(this.day * DAY_MS).toISOString().slice(0, 10);
  }
}

export type FormulaValue = number | string | boolean | FormulaDate | null;

type Operator =
  | '+'
  | '-'
  | '*'
  | '/'
  | '&'
  | '='
  | '<>'
  | '<'
  | '>'
  | '<='
  | '>=';

export type FormulaTree =
  | { type: 'value'; value: number | string | boolean }
  | { type: 'field'; id: string }
  | { type: 'negative'; of: FormulaTree }
  | { type: 'operation'; operator: Operator; a: FormulaTree; b: FormulaTree }
  | { type: 'call'; name: FormulaFunctionName; args: FormulaTree[] };

/** Every function there is: how it is written, and what it gives. */
export const formulaFunctions = {
  IF: ['condition, then, otherwise', 'One value or another', 2, 3],
  IFS: ['condition, value, …', 'The value after the first true one', 2, 50],
  AND: ['condition, …', 'Whether all are true', 1, 50],
  OR: ['condition, …', 'Whether any is true', 1, 50],
  NOT: ['condition', 'The opposite', 1, 1],
  ISBLANK: ['value', 'Whether there is nothing', 1, 1],
  IFERROR: ['value, instead', 'Another value in place of an error', 2, 2],
  ROUND: ['number, digits', 'Rounded to this many decimals', 2, 2],
  INT: ['number', 'The next whole number down', 1, 1],
  ABS: ['number', 'Without the minus sign', 1, 1],
  MIN: ['value, …', 'The lowest number or earliest date', 1, 50],
  MAX: ['value, …', 'The highest number or latest date', 1, 50],
  LEN: ['text', 'How many characters', 1, 1],
  EXACT: ['text, text', 'Whether both are the same, case included', 2, 2],
  DATE: ['year, month, day', 'A date', 3, 3],
  EDATE: ['date, months', 'The date some months later', 2, 2],
  DAYS: ['end, start', 'Days from the start to the end', 2, 2],
  YEAR: ['date', 'The year as a number', 1, 1],
  MONTH: ['date', 'The month, 1 to 12', 1, 1],
  DAY: ['date', 'The day of the month', 1, 1],
  WEEKDAY: ['date, start', 'The day of the week. 2 starts on Monday', 1, 2],
} as const satisfies Record<
  string,
  readonly [args: string, gives: string, min: number, max: number]
>;

export type FormulaFunctionName = keyof typeof formulaFunctions;

export const FORMULA_LENGTH = 2000;
const LONGEST_TEXT = 10_000;
const DEEPEST = 50;

const TOKEN =
  /\s*(?:(\d+(?:\.\d+)?|\.\d+)|"((?:[^"]|"")*)"|\[([^[\]]+)\]|([A-Za-z]+)|(<=|>=|<>|[-+*/&=<>(),]))/y;

type Token =
  | { type: 'value'; value: number | string }
  | { type: 'field'; id: string }
  | { type: 'word'; word: string }
  | { type: 'sign'; sign: string };

const readTokens = (text: string): Token[] => {
  const tokens: Token[] = [];
  const end = text.trimEnd().length;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < end) {
    const from = TOKEN.lastIndex;
    const match = TOKEN.exec(text);
    if (!match) return fail('syntax', text.slice(from, from + 20).trim());
    const [, number, string, field, word, sign] = match;
    if (number !== undefined)
      tokens.push({ type: 'value', value: finite(Number(number)) });
    else if (string !== undefined)
      tokens.push({ type: 'value', value: string.replaceAll('""', '"') });
    else if (field !== undefined) tokens.push({ type: 'field', id: field });
    else if (word !== undefined)
      tokens.push({ type: 'word', word: word.toUpperCase() });
    else tokens.push({ type: 'sign', sign: sign! });
  }
  return tokens;
};

const isFunction = (word: string): word is FormulaFunctionName =>
  Object.hasOwn(formulaFunctions, word);

/** Throws a `FormulaError` that says what is wrong. */
export const parseFormula = (text: string): FormulaTree => {
  if (text.length > FORMULA_LENGTH) fail('syntax');
  const tokens = readTokens(text);
  let at = 0;
  let depth = 0;

  const is = (...signs: string[]) => {
    const token = tokens[at];
    return token?.type === 'sign' && signs.includes(token.sign);
  };
  const eat = (sign: string) => {
    if (!is(sign)) fail('syntax', `“${sign}” is missing`);
    at++;
  };
  const inside = <T>(read: () => T): T => {
    if (++depth > DEEPEST) fail('syntax');
    const result = read();
    depth--;
    return result;
  };
  const chain =
    (next: () => FormulaTree, ...signs: Operator[]) =>
    (): FormulaTree => {
      let a = next();
      while (is(...signs)) {
        const { sign } = tokens[at++] as { sign: Operator };
        a = { type: 'operation', operator: sign, a, b: next() };
      }
      return a;
    };
  const readCall = (name: FormulaFunctionName): FormulaTree => {
    eat('(');
    const args: FormulaTree[] = [];
    if (!is(')'))
      do args.push(readAll());
      while (is(',') && ++at);
    eat(')');
    const [, , min, max] = formulaFunctions[name];
    if (
      args.length < min ||
      args.length > max ||
      (name === 'IFS' && args.length % 2 === 1)
    )
      fail('syntax', `${name}(${formulaFunctions[name][0]})`);
    return { type: 'call', name, args };
  };
  const readOne = (): FormulaTree => {
    const token = tokens[at++];
    if (!token) return fail('syntax', 'something is missing at the end');
    if (token.type === 'value' || token.type === 'field') return token;
    if (token.type === 'word') {
      const { word } = token;
      if ((word === 'TRUE' || word === 'FALSE') && !is('('))
        return { type: 'value', value: word === 'TRUE' };
      if (!isFunction(word)) return fail('function', word);
      return inside(() => readCall(word));
    }
    if (token.sign === '-')
      return inside(() => ({ type: 'negative', of: readOne() }));
    if (token.sign === '(')
      return inside(() => {
        const tree = readAll();
        eat(')');
        return tree;
      });
    return fail('syntax', token.sign);
  };
  const readProduct = chain(readOne, '*', '/');
  const readSum = chain(readProduct, '+', '-');
  const readText = chain(readSum, '&');
  const readAll = chain(readText, '=', '<>', '<', '>', '<=', '>=');

  const tree = readAll();
  if (at < tokens.length) {
    const rest = tokens[at]!;
    fail(
      'syntax',
      rest.type === 'sign'
        ? rest.sign
        : rest.type === 'word'
          ? rest.word
          : 'a sign is missing between two values'
    );
  }
  return tree;
};

/** The fields a formula reads, each once, in the order it names them. */
export const getFormulaFieldIds = (tree: FormulaTree): string[] => {
  const ids = new Set<string>();
  const visit = (node: FormulaTree) => {
    if (node.type === 'field') ids.add(node.id);
    else if (node.type === 'negative') visit(node.of);
    else if (node.type === 'call') node.args.forEach(visit);
    else if (node.type === 'operation') {
      visit(node.a);
      visit(node.b);
    }
  };
  visit(tree);
  return [...ids];
};

/** Puts something else between the brackets, and leaves texts alone. */
export const mapFormulaFields = (
  text: string,
  map: (field: string) => string
): string =>
  text.replace(/"(?:[^"]|"")*"|\[([^[\]]+)\]/g, (whole, field?: string) =>
    field === undefined ? whole : `[${map(field)}]`
  );

const finite = (value: number) =>
  Number.isFinite(value) ? value : fail('number');

// The digits a number is sure of. 0.1 + 0.2 is 0.3 here.
const sure = (value: number) => Number(value.toPrecision(15));

const toNumber = (value: FormulaValue): number =>
  value === null ? 0 : typeof value === 'number' ? value : fail('type');

const toText = (value: FormulaValue): string =>
  value === null
    ? ''
    : typeof value === 'number'
      ? String(sure(value))
      : typeof value === 'boolean'
        ? String(value).toUpperCase()
        : String(value);

const toCondition = (value: FormulaValue): boolean =>
  value === null ? false : typeof value === 'boolean' ? value : fail('type');

/** Null for a blank, which stands for a date field without a date. */
const toDay = (value: FormulaValue): number | null =>
  value === null
    ? null
    : value instanceof FormulaDate
      ? value.day
      : fail('type');

const round = (value: number, digits: number): number => {
  const places = Math.trunc(digits);
  if (Math.abs(places) > 15) fail('number');
  const shift = (number: number, by: number) => {
    const [base, exponent = '0'] = String(number).split('e');
    return Number(`${base}e${Number(exponent) + by}`);
  };
  // By its digits: 1.005 times 100 is a little less than 100.5.
  const size = Math.round(shift(Math.abs(sure(value)), places));
  return size === 0 ? 0 : Math.sign(value) * shift(size, -places);
};

const addMonths = (day: number, months: number) => {
  const date = new Date(day * DAY_MS);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + Math.trunc(months);
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(date.getUTCDate(), last)) / DAY_MS;
};

const addDays = (day: number | null, days: number) =>
  new FormulaDate(day === null ? null : day + Math.trunc(days));

const calculateSum = (
  a: FormulaValue,
  b: FormulaValue,
  sign: 1 | -1
): FormulaValue => {
  if (a instanceof FormulaDate && b instanceof FormulaDate) {
    if (sign === 1) return fail('type');
    return a.day === null || b.day === null ? null : a.day - b.day;
  }
  if (a instanceof FormulaDate) return addDays(a.day, sign * toNumber(b));
  if (b instanceof FormulaDate)
    return sign === 1 ? addDays(b.day, toNumber(a)) : fail('type');
  return finite(toNumber(a) + sign * toNumber(b));
};

/** Below, at or above zero. NaN for a date and an empty one: neither is later. */
const compare = (a: FormulaValue, b: FormulaValue): number => {
  if (a instanceof FormulaDate || b instanceof FormulaDate) {
    const [left, right] = [toDay(a), toDay(b)];
    if (left === null || right === null) return left === right ? 0 : NaN;
    return left - right;
  }
  const blank = (other: FormulaValue) =>
    typeof other === 'string' ? '' : typeof other === 'boolean' ? false : 0;
  let left = a ?? blank(b);
  let right = b ?? blank(a);
  if (typeof left !== typeof right) return fail('type');
  if (typeof left === 'number' && typeof right === 'number') {
    left = sure(left);
    right = sure(right);
  } else if (typeof left === 'string' && typeof right === 'string') {
    left = left.toLowerCase();
    right = right.toLowerCase();
  }
  return left < right ? -1 : left > right ? 1 : 0;
};

const findExtreme = (values: FormulaValue[], sign: 1 | -1): FormulaValue => {
  const isDate = values.some((value) => value instanceof FormulaDate);
  const known = values.flatMap((value) => {
    const number = isDate
      ? toDay(value)
      : value === null
        ? null
        : toNumber(value);
    return number === null ? [] : [sign * number];
  });
  if (known.length === 0) return isDate ? new FormulaDate(null) : null;
  const best = sign * Math.max(...known);
  return isDate ? new FormulaDate(best) : best;
};

const readPart = (
  value: FormulaValue,
  read: (date: Date) => number
): number | null => {
  const day = toDay(value);
  return day === null ? null : read(new Date(day * DAY_MS));
};

const makeDate = (year: number, month: number, day: number) =>
  // Date.UTC takes the years up to 99 for 1900 and later.
  year < 1000
    ? fail('number')
    : new FormulaDate(
        Date.UTC(Math.trunc(year), Math.trunc(month) - 1, Math.trunc(day)) /
          DAY_MS
      );

/**
 * The value of a formula for one row. `readField` gives what the row has in a
 * field, and may throw a `FormulaError` itself.
 */
export const runFormula = (
  tree: FormulaTree,
  readField: (id: string) => FormulaValue
): FormulaValue => {
  const run = (node: FormulaTree): FormulaValue => {
    switch (node.type) {
      case 'value':
        return node.value;
      case 'field':
        return readField(node.id);
      case 'negative':
        return -toNumber(run(node.of));
      case 'operation':
        return runOperation(node.operator, run(node.a), run(node.b));
      case 'call':
        return runCall(node.name, node.args);
    }
  };

  const runOperation = (
    operator: Operator,
    a: FormulaValue,
    b: FormulaValue
  ): FormulaValue => {
    switch (operator) {
      case '+':
        return calculateSum(a, b, 1);
      case '-':
        return calculateSum(a, b, -1);
      case '*':
        return finite(toNumber(a) * toNumber(b));
      case '/':
        return toNumber(b) === 0
          ? fail('zero')
          : finite(toNumber(a) / toNumber(b));
      case '&': {
        const text = toText(a) + toText(b);
        return text.length > LONGEST_TEXT ? fail('number') : text;
      }
      case '=':
        return compare(a, b) === 0;
      case '<>':
        return compare(a, b) !== 0;
      case '<':
        return compare(a, b) < 0;
      case '>':
        return compare(a, b) > 0;
      case '<=':
        return compare(a, b) <= 0;
      case '>=':
        return compare(a, b) >= 0;
    }
  };

  const runCall = (
    name: FormulaFunctionName,
    args: FormulaTree[]
  ): FormulaValue => {
    const get = (index: number) => {
      const arg = args[index];
      return arg ? run(arg) : null;
    };
    switch (name) {
      case 'IF':
        return toCondition(get(0)) ? get(1) : get(2);
      case 'IFS':
        for (let index = 0; index < args.length; index += 2)
          if (toCondition(get(index))) return get(index + 1);
        return null;
      case 'IFERROR':
        try {
          return get(0);
        } catch (error) {
          if (error instanceof FormulaError) return get(1);
          throw error;
        }
      case 'AND':
        return args.map(run).map(toCondition).every(Boolean);
      case 'OR':
        return args.map(run).map(toCondition).some(Boolean);
      case 'NOT':
        return !toCondition(get(0));
      case 'ISBLANK':
        return toText(get(0)) === '';
      case 'ROUND':
        return round(toNumber(get(0)), toNumber(get(1)));
      case 'INT':
        return Math.floor(sure(toNumber(get(0))));
      case 'ABS':
        return Math.abs(toNumber(get(0)));
      case 'MIN':
        return findExtreme(args.map(run), -1);
      case 'MAX':
        return findExtreme(args.map(run), 1);
      case 'LEN':
        return [...toText(get(0))].length;
      case 'EXACT':
        return toText(get(0)) === toText(get(1));
      case 'DATE':
        return makeDate(toNumber(get(0)), toNumber(get(1)), toNumber(get(2)));
      case 'EDATE': {
        const day = toDay(get(0));
        const months = toNumber(get(1));
        return new FormulaDate(day === null ? null : addMonths(day, months));
      }
      case 'DAYS': {
        const [end, start] = [toDay(get(0)), toDay(get(1))];
        return end === null || start === null ? null : end - start;
      }
      case 'YEAR':
        return readPart(get(0), (date) => date.getUTCFullYear());
      case 'MONTH':
        return readPart(get(0), (date) => date.getUTCMonth() + 1);
      case 'DAY':
        return readPart(get(0), (date) => date.getUTCDate());
      case 'WEEKDAY': {
        const start = args.length === 2 ? get(1) : 1;
        if (start !== 1 && start !== 2) return fail('number');
        return readPart(
          get(0),
          (date) => ((date.getUTCDay() + 8 - start) % 7) + 1
        );
      }
    }
  };

  return run(tree);
};

export const formulaResultTypes = [
  'number',
  'text',
  'date',
  'boolean',
] as const;

export type FormulaResultType = (typeof formulaResultTypes)[number];

/**
 * A result as it is saved: a date as its day, and nothing as null. Throws when
 * the formula gives another kind of value than its field is meant to have.
 */
export const readFormulaResult = (
  value: FormulaValue,
  resultType: FormulaResultType
): number | string | boolean | null => {
  if (value === null || (value instanceof FormulaDate && value.day === null))
    return null;
  switch (resultType) {
    case 'text':
      return toText(value) || null;
    case 'number':
      return sure(toNumber(value));
    case 'date':
      return value instanceof FormulaDate ? value.toString() : fail('type');
    case 'boolean':
      return toCondition(value);
  }
};
