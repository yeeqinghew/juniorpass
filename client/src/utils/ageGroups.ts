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
