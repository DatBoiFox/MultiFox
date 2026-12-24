/** `base`, or `base-2`, `base-3`, … : the first one that is not taken. */
export function freeName(base: string, taken: (name: string) => boolean): string {
  let name = base;

  for (let i = 2; taken(name); i++) {
    name = `${base}-${i}`;
  }

  return name;
}
