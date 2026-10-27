/** Expand ${env:NAME} references. Keys are referenced, not stored, by default. */
export function expandSecret(value: string | undefined): string | undefined {
  if (!value) {
    return value;
  }

  return value.replace(/\$\{env:([A-Za-z0-9_]+)\}/g, (_, name: string) => process.env[name] ?? "");
}

export function expandRecord(rec: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!rec) {
    return rec;
  }

  return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, expandSecret(v) ?? ""]));
}

/** Mask a secret for display. */
export function mask(value: string | undefined): string {
  if (!value) {
    return "(none)";
  }

  if (value.includes("${env:")) {
    return value;
  }

  return value.length <= 8 ? "****" : `${value.slice(0, 4)}…${value.slice(-4)}`;
}
