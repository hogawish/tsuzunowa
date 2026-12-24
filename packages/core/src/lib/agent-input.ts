import { z } from 'zod/v4';

/** Refuses a request and names the part of it that has to change. */
export class AgentInputError extends Error {
  public readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.name = 'AgentInputError';
    // A request as a whole has no name of its own.
    this.path = path.replace(/^\./, '').slice(0, 500) || 'request';
  }
}

const MAX_JSON_DEPTH = 64;

/**
 * Plain objects nested deeper than any valid request would exhaust the stack
 * while they are read, so they are turned away first. PostgreSQL cannot store
 * a NUL or half of a surrogate pair in JSON.
 */
const checkRaw = (input: unknown, root: string) => {
  const pending: [value: unknown, path: string, depth: number][] = [
    [input, root, 0],
  ];
  while (pending.length > 0) {
    const [value, path, depth] = pending.pop()!;
    if (typeof value === 'string') {
      if (value.includes('\0') || /\p{Surrogate}/u.test(value))
        throw new AgentInputError(path, 'Contains a character without a text');
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    if (depth >= MAX_JSON_DEPTH)
      throw new AgentInputError(root, 'Nested too deep');
    for (const [key, child] of Object.entries(value)) {
      if (key.includes('\0') || /\p{Surrogate}/u.test(key))
        throw new AgentInputError(path, 'Contains a character without a text');
      pending.push([
        child,
        Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`,
        depth + 1,
      ]);
    }
  }
};

type Issue = z.core.$ZodIssue;

const formatPath = (root: string, path: readonly PropertyKey[]) =>
  path.reduce<string>(
    (text, key) =>
      typeof key === 'number' ? `${text}[${key}]` : `${text}.${String(key)}`,
    root
  );

/** Follows a choice of shapes into the one that the input came closest to. */
const nearestIssue = (
  issue: Issue,
  base: readonly PropertyKey[]
): { path: PropertyKey[]; message: string } => {
  const path = [...base, ...issue.path];
  if (issue.code !== 'invalid_union')
    return { path, message: issue.message.slice(0, 300) };
  const nested = issue.errors
    .flatMap((branch) => (branch[0] ? [nearestIssue(branch[0], path)] : []))
    .sort((a, b) => b.path.length - a.path.length);
  return nested[0] && nested[0].path.length > path.length
    ? nested[0]
    : { path, message: issue.message.slice(0, 300) };
};

export const parseAgentInput = <Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
  root: string
): z.output<Schema> => {
  checkRaw(input, root);
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const { path, message } = nearestIssue(result.error.issues[0]!, []);
  throw new AgentInputError(formatPath(root, path), message);
};
