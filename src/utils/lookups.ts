// Shared id → name lookups for views (issue 199). Each view keeps its own fallback text.

interface Named {
  id: string;
  name?: string | null;
}

/** The `name` of the item with this id, or `fallback` when the id is empty, unknown or the name is blank. */
export const nameById = (
  items: readonly Named[],
  id: string | null | undefined,
  fallback: string,
): string => {
  if (!id) return fallback;
  return items.find((item) => item.id === id)?.name || fallback;
};
