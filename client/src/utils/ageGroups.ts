type AgeGroupDefinition = {
  name?: string;
  min_age?: number | string | null;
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
