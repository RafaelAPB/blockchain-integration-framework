/** A detached copy of a protocol artifact (plain data and signature bytes). */
export function copyArtifact<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();
  const copy = (item: unknown): unknown => {
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return seen.get(item);
    if (item instanceof Uint8Array) return Uint8Array.from(item);
    if (Array.isArray(item)) {
      const array: unknown[] = [];
      seen.set(item, array);
      for (const element of item) array.push(copy(element));
      return array;
    }
    // Null prototype preserves member ids and state keys such as "__proto__".
    const object: Record<string, unknown> = Object.create(null);
    seen.set(item, object);
    for (const [key, field] of Object.entries(item)) object[key] = copy(field);
    return object;
  };
  return copy(value) as T;
}
