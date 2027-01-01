/** Saved IDs consume a slot even when filtered out. Never repeat a saved
 * record in the sorted tail. Build once per order, not once per page. */
export function tableSlots(ids: readonly string[], saved: readonly string[]) {
  if (!saved.length) return ids;
  const remaining = new Set(ids);
  const slots: (string | undefined)[] = saved.map((id) =>
    remaining.delete(id) ? id : undefined
  );
  return slots.concat([...remaining]);
}

export function pageDelta(
  slots: readonly (string | undefined)[],
  start: number,
  end: number
) {
  return slots.slice(start, end).filter((id): id is string => !!id);
}
