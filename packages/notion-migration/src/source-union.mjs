// This identity decision is shared by streaming and browser adapters. Adapters
// supply fingerprints of parsed content/references, never titles as identity.
export function unifyNotionSources(candidates) {
  const groups = new Map();
  const paths = new Set();
  const identities = new Map();
  for (const candidate of candidates) {
    if (
      !candidate.path ||
      paths.has(candidate.path) ||
      typeof candidate.content !== 'string' ||
      !candidate.content ||
      typeof candidate.references !== 'string' ||
      !candidate.references
    )
      throw new Error('Missing or duplicate source identity evidence.');
    paths.add(candidate.path);
    if (!/^[a-f0-9]{32}$/.test(candidate.id))
      throw new Error('Invalid canonical Notion source ID.');
    if (!['document', 'csv'].includes(candidate.format))
      throw new Error('Invalid source representation.');
    if (
      candidate.kind &&
      !['page', 'database', 'record'].includes(candidate.kind)
    )
      throw new Error('Invalid source kind.');
    if (
      candidate.localHierarchy !== undefined &&
      typeof candidate.localHierarchy !== 'boolean'
    )
      throw new Error('Invalid local hierarchy evidence.');
    for (const value of [candidate.modified, candidate.weight])
      if (value !== undefined && !Number.isFinite(value))
        throw new Error('Invalid source version evidence.');
    for (const claims of [candidate.parents ?? [], candidate.owners ?? []])
      if (
        !Array.isArray(claims) ||
        claims.some((value) => typeof value !== 'string' || !value)
      )
        throw new Error('Invalid source ownership evidence.');
    const key = candidate.format + ':' + candidate.id;
    const group = groups.get(key) ?? [];
    group.push(candidate);
    groups.set(key, group);
    const identity = identities.get(candidate.id) ?? [];
    identity.push(candidate);
    identities.set(candidate.id, identity);
  }
  const aliases = new Map();
  const held = new Set();
  const conflicts = [];
  const representatives = [];
  const versions = [];
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const incompatible = new Set();
  for (const [id, entries] of [...identities].sort(([a], [b]) =>
    compare(a, b)
  )) {
    const owners = new Set(entries.flatMap((entry) => entry.owners ?? []));
    const parents = new Set(entries.flatMap((entry) => entry.parents ?? []));
    const reason =
      new Set(entries.map(({ kind }) => kind).filter(Boolean)).size > 1
        ? 'source-kind-conflict'
        : owners.size > 1
          ? 'row-owner-conflict'
          : parents.size > 1 || (parents.size > 0 && owners.size > 0)
            ? 'parent-conflict'
            : null;
    if (reason) {
      incompatible.add(id);
      entries.forEach(({ path }) => held.add(path));
      conflicts.push({
        id,
        format:
          new Set(entries.map(({ format }) => format)).size > 1
            ? 'mixed'
            : entries[0].format,
        reason,
        paths: entries.map(({ path }) => path).sort(),
        ...(owners.size > 0 && { owners: [...owners].sort() }),
        ...(parents.size > 0 && { parents: [...parents].sort() }),
      });
    }
  }
  for (const [, entries] of [...groups].sort(([a], [b]) => compare(a, b))) {
    // Preserve the copy which carries confirmed hierarchy/ownership evidence.
    // A standalone export copy must not erase a nested copy's only parent hint.
    const support = (entry) => Number(entry.localHierarchy === true);
    // Equal copies come from the export that holds the most, so that a page
    // stays beside the rows and pages it was written with.
    entries.sort(
      (a, b) =>
        support(b) - support(a) ||
        (b.weight ?? 0) - (a.weight ?? 0) ||
        compare(a.path, b.path)
    );
    let first = entries[0];
    if (incompatible.has(first.id)) continue;
    const owners = new Set(entries.flatMap((entry) => entry.owners ?? []));
    const parents = new Set(entries.flatMap((entry) => entry.parents ?? []));
    const contents = new Set(entries.map((entry) => entry.content));
    const references = new Set(entries.map((entry) => entry.references));
    const reason =
      owners.size > 1
        ? 'row-owner-conflict'
        : parents.size > 1 || (parents.size > 0 && owners.size > 0)
          ? 'parent-conflict'
          : null;
    const difference =
      contents.size > 1
        ? 'content-conflict'
        : references.size > 1
          ? 'reference-conflict'
          : null;
    const latest = !reason && difference ? latestVersion(entries) : null;
    if (latest) {
      first = latest;
      versions.push({
        id: first.id,
        format: first.format,
        path: first.path,
        older: entries
          .filter((entry) => !sameVersion(entry, latest))
          .map(({ path }) => path),
      });
    }
    if (reason ?? (latest ? null : difference)) {
      entries.forEach(({ path }) => held.add(path));
      conflicts.push({
        id: first.id,
        format: first.format,
        reason: reason ?? difference,
        paths: entries.map(({ path }) => path),
        ...(owners.size > 0 && { owners: [...owners].sort() }),
        ...(parents.size > 0 && { parents: [...parents].sort() }),
      });
      continue;
    }
    representatives.push(first.path);
    for (const entry of entries)
      if (entry !== first) aliases.set(entry.path, first.path);
  }
  return { aliases, held, conflicts, representatives, versions };
}

const sameVersion = (a, b) =>
  a.content === b.content && a.references === b.references;

/** The copy written last, or null when the times do not single one out. Two
 * different copies in one export are not an older and a newer one. */
function latestVersion(entries) {
  if (entries.some(({ modified, source }) => modified === undefined || !source))
    return null;
  const time = Math.max(...entries.map(({ modified }) => modified));
  const last = entries.find(({ modified }) => modified === time);
  const settled = entries.every(
    (entry) =>
      sameVersion(entry, last) ||
      (entry.modified < time && entry.source !== last.source)
  );
  return settled ? entries.find((entry) => sameVersion(entry, last)) : null;
}
