import {
  FORMULA_LENGTH,
  FormulaError,
  type FormulaResultType,
  parseFormula,
} from '@colanode/core';

/*
 * Turns a formula of Notion into one of ours. It is read as a tree first, since
 * what a sign means depends on the kinds of value around it. A formula that
 * cannot be brought over with the same meaning is not brought over at all, and
 * every reason found is given.
 */

/** What a formula can read: a column of the import, by the kind of its values. */
export type NotionFormulaInput = {
  fieldId: string;
  type: FormulaResultType;
};

export type NotionFormulaProblem = {
  reason:
    | 'syntax'
    /** Another column, that the import does not have or a formula cannot read. */
    | 'column'
    | 'function'
    /** Lists, and the rows of a relation. */
    | 'list'
    /** The clock, or a time of day. */
    | 'time'
    /** Two kinds of value that do not go together, or not in the same way. */
    | 'type'
    | 'length';
  detail: string;
};

export type NotionFormulaResult =
  | { expression: string; resultType: FormulaResultType; reads: string[] }
  | { problems: NotionFormulaProblem[] };

type Tree =
  | { is: 'value'; value: number | string | boolean }
  | { is: 'column'; name?: string; id?: string }
  | { is: 'name'; name: string }
  | { is: 'list' }
  | { is: 'call'; name: string; args: Tree[] };

type Token = { is: 'value' | 'column' | 'name' | 'sign' | 'end'; text: string };

class Problem extends Error {
  constructor(
    public readonly reason: NotionFormulaProblem['reason'],
    public readonly detail: string
  ) {
    super(detail);
  }
}

const TOKEN =
  /(?:\s|\/\*[\s\S]*?\*\/)*(?:(\d+(?:\.\d+)?|\.\d+)|"((?:[^"\\]|\\[\s\S])*)"|\{\{notion:block_property:([^:}]+)[^}]*\}\}|([\p{L}_][\p{L}\p{M}\p{N}_]*)|(==|!=|<=|>=|&&|\|\||[-+*/%^<>!?:.,()[\]])|($))/uy;

const readTokens = (text: string): Token[] => {
  const tokens: Token[] = [];
  TOKEN.lastIndex = 0;
  for (;;) {
    const from = TOKEN.lastIndex;
    const match = TOKEN.exec(text);
    if (!match) throw new Problem('syntax', text.slice(from, from + 20).trim());
    const [, number, string, column, name, sign] = match;
    if (number !== undefined) tokens.push({ is: 'value', text: number });
    else if (string !== undefined)
      tokens.push({ is: 'value', text: `"${string}` });
    else if (column !== undefined) tokens.push({ is: 'column', text: column });
    else if (name !== undefined) tokens.push({ is: 'name', text: name });
    else if (sign !== undefined) tokens.push({ is: 'sign', text: sign });
    else {
      tokens.push({ is: 'end', text: '' });
      return tokens;
    }
  }
};

// A mark that means nothing, as in "C:\files", stays as it was written.
const escapes: Record<string, string> = {
  n: '\n',
  t: '\t',
  '"': '"',
  '\\': '\\',
};
const readString = (text: string) =>
  text.replace(/\\([\s\S])/g, (whole, next: string) => escapes[next] ?? whole);

/** From the loosest to the tightest. */
const signs: Record<string, string>[] = [
  { or: 'or', '||': 'or' },
  { and: 'and', '&&': 'and' },
  { '==': 'equal', '!=': 'unequal' },
  { '>': 'larger', '<': 'smaller', '>=': 'largerEq', '<=': 'smallerEq' },
  { '+': 'add', '-': 'subtract' },
  { '*': 'multiply', '/': 'divide', '%': 'mod' },
];

const readTree = (text: string): Tree => {
  const tokens = readTokens(text);
  let at = 0;
  const is = (sign: string) =>
    tokens[at]!.is === 'sign' && tokens[at]!.text === sign;
  const eat = (sign: string) => {
    if (!is(sign)) throw new Problem('syntax', tokens[at]!.text || sign);
    at++;
  };
  const call = (name: string, ...args: Tree[]): Tree => ({
    is: 'call',
    name,
    args,
  });
  const readList = (end: string) => {
    const items: Tree[] = [];
    while (!is(end)) {
      items.push(readAll());
      if (!is(end)) eat(',');
    }
    at++;
    return items;
  };
  const readOne = (): Tree => {
    const token = tokens[at++]!;
    if (token.is === 'value')
      return {
        is: 'value',
        value: token.text.startsWith('"')
          ? readString(token.text.slice(1))
          : Number(token.text),
      };
    if (token.is === 'column') return { is: 'column', id: token.text };
    if (token.is === 'name') {
      if (token.text === 'true' || token.text === 'false')
        return { is: 'value', value: token.text === 'true' };
      if (!is('(')) return { is: 'name', name: token.text };
      at++;
      const args = readList(')');
      if (token.text !== 'prop') return call(token.text, ...args);
      const [name] = args;
      if (name?.is !== 'value' || typeof name.value !== 'string')
        throw new Problem('syntax', 'prop');
      return { is: 'column', name: name.value };
    }
    if (token.text === '(') {
      const tree = readAll();
      eat(')');
      return tree;
    }
    if (token.text === '[') {
      readList(']');
      return { is: 'list' };
    }
    throw new Problem('syntax', token.text || 'the end');
  };
  const readDotted = (): Tree => {
    let tree = readOne();
    while (is('.')) {
      at++;
      const name = tokens[at++]!;
      if (name.is !== 'name') throw new Problem('syntax', '.');
      if (is('(')) {
        at++;
        tree = call(name.text, tree, ...readList(')'));
      } else tree = call(name.text, tree);
    }
    return tree;
  };
  const readPower = (): Tree => {
    const tree = readDotted();
    if (!is('^')) return tree;
    at++;
    return call('pow', tree, readSigned());
  };
  const readSigned = (): Tree => {
    const token = tokens[at]!;
    if (is('-')) {
      at++;
      return call('unaryMinus', readSigned());
    }
    if (is('!') || (token.is === 'name' && token.text === 'not')) {
      at++;
      return call('not', readSigned());
    }
    return readPower();
  };
  const readLevel = (level: number): Tree => {
    const known = signs[level];
    if (!known) return readSigned();
    let tree = readLevel(level + 1);
    for (;;) {
      const token = tokens[at]!;
      const name =
        token.is === 'sign' || token.is === 'name'
          ? Object.hasOwn(known, token.text) && known[token.text]
          : false;
      if (!name) return tree;
      at++;
      tree = call(name, tree, readLevel(level + 1));
    }
  };
  const readAll = (): Tree => {
    const tree = readLevel(0);
    if (!is('?')) return tree;
    at++;
    const then = readAll();
    eat(':');
    return call('if', tree, then, readAll());
  };
  const tree = readAll();
  if (tokens[at]!.is !== 'end') throw new Problem('syntax', tokens[at]!.text);
  return tree;
};

/** `mixed` can be shown as text, and nothing else can be done with it. */
type Kind = FormulaResultType | 'blank' | 'mixed' | 'unknown';
type Part = {
  text: string;
  kind: Kind;
  /** How tightly its last sign binds. Higher needs no brackets. */
  level: number;
  /** Set for what the formula says itself. */
  value?: number | string | boolean;
};

const WHOLE = 5;
const levels: Record<string, number> = {
  '&': 2,
  '+': 3,
  '-': 3,
  '*': 4,
  '/': 4,
};

const BLANK: Part = { text: 'IF(FALSE, 0)', kind: 'blank', level: WHOLE };
const UNKNOWN: Part = { text: '0', kind: 'unknown', level: WHOLE };

const listFunctions = new Set(
  'at first last slice sort reverse map filter find findIndex some every includes unique flat join split match count current index'.split(
    ' '
  )
);
const timeFunctions = new Set(
  'now today timestamp fromTimestamp hour minute formatDate parseDate'.split(
    ' '
  )
);

/** With only these, what one part lacks the whole formula lacks. */
const arithmetic = new Set(
  'add subtract multiply divide unaryMinus round abs floor ceil toNumber'.split(
    ' '
  )
);
const isAnyCall = (tree: Tree, test: (name: string) => boolean): boolean =>
  tree.is === 'call' &&
  (test(tree.name) || tree.args.some((arg) => isAnyCall(arg, test)));

const compares: Record<string, string> = {
  equal: '=',
  unequal: '<>',
  larger: '>',
  smaller: '<',
  largerEq: '>=',
  smallerEq: '<=',
};
const sums: Record<string, string> = { subtract: '-', multiply: '*' };

const decode = (id: string) => {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
};

/** The relation that a formula does nothing but count the rows of. */
export const readNotionRowCount = (
  expression: string
): { name?: string; id?: string } | undefined => {
  try {
    const tree = readTree(expression);
    const [of] = tree.is === 'call' && tree.name === 'length' ? tree.args : [];
    return of?.is === 'column'
      ? { name: of.name, ...(of.id !== undefined && { id: decode(of.id) }) }
      : undefined;
  } catch (error) {
    if (error instanceof Problem) return undefined;
    throw error;
  }
};

/**
 * What a zero divided by a zero gives. Notion shows an empty cell, or a zero:
 * always, or only where the first number was not filled in. Anything else
 * divided by zero is an empty cell there. Here both would be an error.
 */
export type ZeroByZero = 'blank' | 'zero' | 'empty';

export type NotionFormulaColumns = {
  /** Undefined for a column that a formula here cannot read. */
  byName: (name: string) => NotionFormulaInput | undefined;
  /** By the ID that Notion gives a column, decoded. */
  byId: (id: string) => NotionFormulaInput | undefined;
};

export const convertNotionFormula = (
  expression: string,
  columns: NotionFormulaColumns,
  zeroByZero: ZeroByZero = 'blank'
): NotionFormulaResult => {
  const problems = new Map<string, NotionFormulaProblem>();
  /** When an empty division leaves the whole formula empty. */
  const empties = new Set<string>();
  let hasBranches = false;
  const reads = new Set<string>();
  const fail = (reason: NotionFormulaProblem['reason'], detail: string) => {
    problems.set(`${reason} ${detail}`, { reason, detail });
    return UNKNOWN;
  };

  const whole = ({ text, level }: Part, least = WHOLE) =>
    level < least ? `(${text})` : text;
  const make = (
    name: string,
    kind: Kind,
    ...args: (Part | string)[]
  ): Part => ({
    text: `${name}(${args
      .map((arg) => (typeof arg === 'string' ? arg : arg.text))
      .join(', ')})`,
    kind,
    level: WHOLE,
  });
  const join = (sign: string, kind: Kind, a: Part, b: Part): Part => {
    const level = levels[sign] ?? 1;
    return {
      text: `${whole(a, level)} ${sign} ${whole(b, level + 1)}`,
      kind,
      level,
    };
  };
  const expect = (part: Part, kind: Kind, where: string): Part =>
    part.kind === kind || part.kind === 'blank' || part.kind === 'unknown'
      ? part
      : fail('type', where);
  const unite = (parts: Part[]): Kind => {
    const kinds = new Set(
      parts.map(({ kind }) => kind).filter((kind) => kind !== 'blank')
    );
    if (kinds.has('unknown')) return 'unknown';
    if (kinds.size <= 1) return [...kinds][0] ?? 'blank';
    // A day is written out differently, so it cannot become a text.
    return kinds.has('date') ? 'unknown' : 'mixed';
  };
  const asText = (part: Part): Part => {
    if (part.kind === 'boolean')
      return make('IF', 'text', part, '"true"', '"false"');
    if (part.kind === 'date' || part.kind === 'mixed')
      return fail('type', 'text');
    return part;
  };

  const compare = (name: string, a: Part, b: Part): Part => {
    const kind = unite([a, b]);
    if (kind === 'unknown')
      return a.kind === kind || b.kind === kind ? UNKNOWN : fail('type', name);
    if (kind === 'mixed') return fail('type', name);
    // Here two texts are the same whatever their case.
    if (kind === 'text') {
      const said = [a.value, b.value].find((value) => value !== undefined);
      const hasCase = (text: string) =>
        text.toLowerCase() !== text.toUpperCase();
      if (typeof said !== 'string' || hasCase(said))
        return name === 'equal'
          ? make('EXACT', 'boolean', a, b)
          : name === 'unequal'
            ? make('NOT', 'boolean', make('EXACT', 'boolean', a, b))
            : fail('type', name);
    }
    return join(compares[name]!, 'boolean', a, b);
  };

  const functions: Record<
    string,
    { args: [min: number, max: number]; write: (args: Part[]) => Part }
  > = {
    add: {
      args: [2, 2],
      write: ([a, b]) => {
        if (a!.kind === 'text' || b!.kind === 'text')
          return join('&', 'text', asText(a!), asText(b!));
        return join(
          '+',
          'number',
          expect(a!, 'number', '+'),
          expect(b!, 'number', '+')
        );
      },
    },
    unaryMinus: {
      args: [1, 1],
      write: ([a]) => ({
        text: `-${whole(expect(a!, 'number', '-'))}`,
        kind: 'number',
        level: WHOLE,
      }),
    },
    sum: {
      args: [1, 50],
      write: (args) =>
        args
          .map((arg) => expect(arg, 'number', 'sum'))
          .reduce((a, b) => join('+', 'number', a, b)),
    },
    and: {
      args: [1, 50],
      write: (args) =>
        make('AND', 'boolean', ...args.map((a) => expect(a, 'boolean', 'and'))),
    },
    or: {
      args: [1, 50],
      write: (args) =>
        make('OR', 'boolean', ...args.map((a) => expect(a, 'boolean', 'or'))),
    },
    not: {
      args: [1, 1],
      write: ([a]) => make('NOT', 'boolean', expect(a!, 'boolean', 'not')),
    },
    if: {
      args: [2, 3],
      write: ([test, then, otherwise = BLANK]) =>
        make(
          'IF',
          unite([then!, otherwise]),
          expect(test!, 'boolean', 'if'),
          then!,
          otherwise
        ),
    },
    ifs: {
      args: [2, 99],
      write: (args) => {
        const pairs = args.length % 2 ? args.slice(0, -1) : args;
        const last = args.length % 2 ? args.at(-1) : undefined;
        const given = pairs.filter((_, index) => index % 2 === 1);
        return make(
          'IFS',
          unite(last ? [...given, last] : given),
          ...pairs.map((arg, index) =>
            index % 2 ? arg : expect(arg, 'boolean', 'ifs')
          ),
          ...(last ? ['TRUE', last] : [])
        );
      },
    },
    empty: {
      args: [0, 1],
      write: ([a]) => {
        if (!a) return BLANK;
        // Zero and an unticked box count as empty there.
        if (a.kind === 'number')
          return { text: `${whole(a, 2)} = 0`, kind: 'boolean', level: 1 };
        if (a.kind === 'boolean') return make('NOT', 'boolean', a);
        if (a.kind === 'mixed') return fail('type', 'empty');
        return make('ISBLANK', 'boolean', a);
      },
    },
    format: {
      args: [1, 1],
      write: ([a]) => {
        const text = asText(a!);
        return text.kind === 'number'
          ? { ...join('&', 'text', text, { ...BLANK, text: '""' }) }
          : text;
      },
    },
    length: {
      args: [1, 1],
      write: ([a]) => make('LEN', 'number', expect(a!, 'text', 'length')),
    },
    round: {
      args: [1, 2],
      write: ([a, digits]) =>
        make(
          'ROUND',
          'number',
          expect(a!, 'number', 'round'),
          digits ? expect(digits, 'number', 'round') : '0'
        ),
    },
    abs: {
      args: [1, 1],
      write: ([a]) => make('ABS', 'number', expect(a!, 'number', 'abs')),
    },
    floor: {
      args: [1, 1],
      write: ([a]) => make('INT', 'number', expect(a!, 'number', 'floor')),
    },
    ceil: {
      args: [1, 1],
      write: ([a]) => ({
        text: `-INT(-${whole(expect(a!, 'number', 'ceil'))})`,
        kind: 'number',
        level: WHOLE,
      }),
    },
    min: {
      args: [1, 50],
      write: (args) =>
        make('MIN', 'number', ...args.map((a) => expect(a, 'number', 'min'))),
    },
    max: {
      args: [1, 50],
      write: (args) =>
        make('MAX', 'number', ...args.map((a) => expect(a, 'number', 'max'))),
    },
    mod: {
      args: [2, 2],
      write: ([a, b]) => {
        const by = b!.value;
        if (typeof by !== 'number' || by <= 0) return fail('function', 'mod');
        // The rest has the sign of the first number there.
        const n = whole(expect(a!, 'number', 'mod'));
        return {
          text: `${n} - ${by} * IF(${n} < 0, -INT(-${n} / ${by}), INT(${n} / ${by}))`,
          kind: 'number',
          level: 3,
        };
      },
    },
    toNumber: {
      args: [1, 1],
      write: ([a]) => expect(a!, 'number', 'toNumber'),
    },
    day: {
      args: [1, 1],
      write: ([a]) => make('WEEKDAY', 'number', expect(a!, 'date', 'day'), '2'),
    },
    date: {
      args: [1, 1],
      write: ([a]) => make('DAY', 'number', expect(a!, 'date', 'date')),
    },
    month: {
      args: [1, 1],
      write: ([a]) => make('MONTH', 'number', expect(a!, 'date', 'month')),
    },
    year: {
      args: [1, 1],
      write: ([a]) => make('YEAR', 'number', expect(a!, 'date', 'year')),
    },
    dateBetween: {
      args: [3, 3],
      write: ([a, b, unit]) =>
        unit!.value === 'days'
          ? make(
              'DAYS',
              'number',
              expect(a!, 'date', 'dateBetween'),
              expect(b!, 'date', 'dateBetween')
            )
          : fail(
              unit!.value === 'minutes' || unit!.value === 'hours'
                ? 'time'
                : 'function',
              `dateBetween ${unit!.value ?? ''}`.trim()
            ),
    },
    divide: {
      args: [2, 2],
      write: ([a, b]) => {
        const parts = [a!, b!].map((part) => expect(part, 'number', '/'));
        const divided = join('/', 'number', parts[0]!, parts[1]!);
        const [first, second] = parts as [Part, Part];
        if (typeof second.value === 'number' && second.value !== 0)
          return divided;
        const byZero = `${whole(second, 2)} = 0`;
        if (
          zeroByZero !== 'blank' &&
          !(typeof first.value === 'number' && first.value !== 0)
        ) {
          const isZero =
            zeroByZero === 'empty' && /^\[[^[\]]+\]$/.test(first.text)
              ? `ISBLANK(${first.text})`
              : `${whole(first, 2)} = 0`;
          return make(
            'IF',
            'number',
            byZero,
            make('IF', 'number', isZero, '0', BLANK),
            divided
          );
        }
        if (hasBranches) return make('IF', 'number', byZero, BLANK, divided);
        empties.add(byZero);
        return divided;
      },
    },
    // Only looks. The words are the same without them.
    style: { args: [1, 50], write: ([a]) => a! },
    unstyle: { args: [1, 50], write: ([a]) => a! },
  };
  for (const [name, sign] of Object.entries(sums))
    functions[name] = {
      args: [2, 2],
      write: ([a, b]) =>
        join(
          sign,
          'number',
          expect(a!, 'number', sign),
          expect(b!, 'number', sign)
        ),
    };
  for (const name of Object.keys(compares))
    functions[name] = {
      args: [2, 2],
      write: ([a, b]) => compare(name, a!, b!),
    };

  type Known = ReadonlyMap<string, Part>;
  const write = (tree: Tree, known: Known): Part => {
    switch (tree.is) {
      case 'value': {
        const { value } = tree;
        if (typeof value === 'number')
          return { text: String(value), kind: 'number', level: WHOLE, value };
        if (typeof value === 'boolean')
          return {
            text: value ? 'TRUE' : 'FALSE',
            kind: 'boolean',
            level: WHOLE,
            value,
          };
        return {
          text: `"${value.replaceAll('"', '""')}"`,
          kind: 'text',
          level: WHOLE,
          value,
        };
      }
      case 'column': {
        const input =
          tree.id === undefined
            ? columns.byName(tree.name!)
            : columns.byId(decode(tree.id));
        if (!input) return fail('column', tree.name ?? decode(tree.id!));
        reads.add(input.fieldId);
        return { text: `[${input.fieldId}]`, kind: input.type, level: WHOLE };
      }
      case 'list':
        return fail('list', '[ ]');
      case 'name':
        return (
          known.get(tree.name) ??
          fail(listFunctions.has(tree.name) ? 'list' : 'syntax', tree.name)
        );
      case 'call':
        return writeCall(tree.name, tree.args, known);
    }
  };
  const writeCall = (name: string, args: Tree[], known: Known): Part => {
    if (name === 'let' || name === 'lets') {
      const inner = new Map(known);
      for (let index = 0; index + 1 < args.length; index += 2) {
        const variable = args[index]!;
        if (variable.is !== 'name') return fail('syntax', name);
        inner.set(variable.name, write(args[index + 1]!, inner));
      }
      return args.length % 2
        ? write(args.at(-1)!, inner)
        : fail('syntax', name);
    }
    if (listFunctions.has(name) || timeFunctions.has(name)) {
      // What is inside a list has columns of other rows, so only the list
      // itself is looked at.
      args.slice(0, 1).forEach((arg) => write(arg, known));
      return fail(listFunctions.has(name) ? 'list' : 'time', name);
    }
    const parts = args.map((arg) => write(arg, known));
    const found = Object.hasOwn(functions, name) ? functions[name] : undefined;
    if (!found) return fail('function', name);
    const [min, max] = found.args;
    if (parts.length < min || parts.length > max) return fail('syntax', name);
    return found.write(parts);
  };

  try {
    const tree = readTree(expression);
    hasBranches = isAnyCall(tree, (name) => !arithmetic.has(name));
    let part = write(tree, new Map());
    if (empties.size > 0)
      part = make(
        'IF',
        part.kind,
        empties.size > 1 ? `OR(${[...empties].join(', ')})` : [...empties][0]!,
        BLANK,
        part
      );
    if (problems.size > 0) return { problems: [...problems.values()] };
    if (part.kind === 'unknown')
      return { problems: [{ reason: 'type', detail: '' }] };
    if (part.text.length > FORMULA_LENGTH)
      return {
        problems: [{ reason: 'length', detail: String(part.text.length) }],
      };
    parseFormula(part.text);
    return {
      expression: part.text,
      resultType:
        part.kind === 'mixed' || part.kind === 'blank' ? 'text' : part.kind,
      reads: [...reads],
    };
  } catch (error) {
    if (error instanceof Problem)
      return { problems: [{ reason: error.reason, detail: error.detail }] };
    if (error instanceof FormulaError)
      return { problems: [{ reason: 'function', detail: error.detail }] };
    throw error;
  }
};
