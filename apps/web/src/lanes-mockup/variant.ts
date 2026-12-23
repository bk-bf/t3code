const query = new URLSearchParams(window.location.search);

function pick<const Options extends ReadonlyArray<string>>(
  name: string,
  options: Options,
): Options[number] {
  const value = query.get(name);
  return options.find((option) => option === value) ?? options[0]!;
}

export const VARIANT = {
  indicator: pick("indicator", ["count", "pips", "pill"]),
  lineage: pick("lineage", ["rows", "switcher"]),
  branch: pick("branch", ["rail", "card", "tag"]),
};
