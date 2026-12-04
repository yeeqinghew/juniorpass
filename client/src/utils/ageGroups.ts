type AgeGroupDefinition = {
  name?: string;
  min_age?: number | string | null;
  max_age?: number | string | null;
};

const getStartAge = (name: string, definitions: AgeGroupDefinition[]) => {
  const definition = definitions.find((group) => group?.name === name);
  const definedAge = Number(definition?.min_age);

  if (Number.isFinite(definedAge)) return definedAge;

  const match = String(name).match(/\d+/);
  return match ? Number(match[0]) : Number.POSITIVE_INFINITY;
};

/** Sorts saved age-group labels from youngest to oldest without changing their values. */
export const sortAgeGroupNames = (
  names: string[],
  definitions: AgeGroupDefinition[] = [],
) =>
  [...names].sort((left, right) => {
    const ageDifference = getStartAge(left, definitions) - getStartAge(right, definitions);
    return ageDifference || left.localeCompare(right);
  });

export const sortAgeGroupDefinitions = <T extends AgeGroupDefinition>(groups: T[]) =>
  [...groups].sort(
    (left, right) =>
      getStartAge(left.name || "", groups) - getStartAge(right.name || "", groups),
  );

/** Returns a compact continuous range when a listing covers every configured age band. */
export const getCompleteAgeRangeLabel = (
  names: string[],
  definitions: AgeGroupDefinition[] = [],
) => {
  const configuredNames = definitions
    .map((group) => group.name)
    .filter((name): name is string => Boolean(name));

  const coversEveryAgeGroup =
    configuredNames.length > 0 &&
    names.length === configuredNames.length &&
    configuredNames.every((name) => names.includes(name));

  if (!coversEveryAgeGroup) return null;

  const orderedGroups = sortAgeGroupDefinitions(definitions);
  const firstAge = getStartAge(orderedGroups[0]?.name || "", definitions);
  const lastAge = getStartAge(
    orderedGroups[orderedGroups.length - 1]?.name || "",
    definitions,
  );

  return Number.isFinite(firstAge) && Number.isFinite(lastAge)
    ? `${firstAge}\u2013${lastAge}+`
    : null;
};

/**
 * Collapses consecutive configured age bands for display only.
 * For example, 0–1 plus 1–2 becomes 0–2, while 3–6 plus 7+ becomes 3–7+.
 */
export const getContinuousAgeRangeLabel = (
  names: string[],
  definitions: AgeGroupDefinition[] = [],
) => {
  if (names.length < 2 || definitions.length === 0) return null;

  const orderedDefinitions = sortAgeGroupDefinitions(definitions).filter((group) =>
    Boolean(group.name),
  );
  const selectedIndexes = sortAgeGroupNames(names, definitions)
    .map((name) => orderedDefinitions.findIndex((group) => group.name === name))
    .filter((index) => index >= 0);

  if (selectedIndexes.length !== names.length) return null;

  const startsAt = selectedIndexes[0];
  const endsAt = selectedIndexes[selectedIndexes.length - 1];
  const hasNoGaps = selectedIndexes.every(
    (index, position) => index === startsAt + position,
  );

  if (!hasNoGaps) return null;

  const firstAge = getStartAge(orderedDefinitions[startsAt]?.name || "", definitions);
  const lastGroup = orderedDefinitions[endsAt];
  const lastAge = getStartAge(lastGroup?.name || "", definitions);
  const maxAge = Number(lastGroup?.max_age);

  if (!Number.isFinite(firstAge) || !Number.isFinite(lastAge)) return null;

  return lastGroup?.max_age === null || lastGroup?.max_age === undefined
    ? `${firstAge}–${lastAge}+`
    : Number.isFinite(maxAge)
      ? `${firstAge}–${maxAge}`
      : null;
};
