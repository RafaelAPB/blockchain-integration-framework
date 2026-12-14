/** The source contracts and logical state domains endorsed for a migration.
 * Domain identifiers cannot contain `/`; local keys may, so splitting at
 * the first slash gives a unique domain and local key. */
export interface IMigrationApplication {
  readonly contracts: readonly string[];
  readonly domains: readonly string[];
}

export type DomainPolicy = "migrated" | "referenced";

export interface IApplicationScope {
  readonly scope: readonly string[];
  readonly application?: IMigrationApplication;
  readonly referencePolicy?: Readonly<Record<string, DomainPolicy>>;
}

/** Legacy scopes are one implicit migrated domain; slashes in old keys
 * are opaque. Explicit applications always use qualified keys. */
export function scopeDomain(cfg: IApplicationScope, key: string): string {
  return cfg.application === undefined
    ? "(legacy)"
    : key.slice(0, key.indexOf("/"));
}

/** For a validated configuration: an unnamed domain policy is migrated. */
export function policyForKey(
  cfg: IApplicationScope,
  key: string,
): DomainPolicy {
  const domain = scopeDomain(cfg, key);
  return cfg.referencePolicy && Object.hasOwn(cfg.referencePolicy, domain)
    ? cfg.referencePolicy[domain]
    : "migrated";
}

function plainRecord(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

function distinctNames(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    [...value].every((name) => typeof name === "string" && name.length > 0) &&
    new Set(value).size === value.length
  );
}

// Only enumerable own data fields enter the signed JSON. A hidden or
// inherited policy must not change the meaning of that same digest.
function signedField(record: object, key: string): boolean {
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field?.enumerable === true && Object.hasOwn(field, "value");
}

/** No malformed explicit policy or application may fall back to legacy. */
export function applicationScopeProblem(cfg: IApplicationScope): string | null {
  if (!distinctNames(cfg.scope)) {
    return "scope must contain distinct non-empty string keys";
  }
  for (const field of ["application", "referencePolicy"]) {
    if (field in cfg && !signedField(cfg, field)) {
      return `${field} must be an own signed configuration field`;
    }
  }
  const { application, referencePolicy } = cfg;
  if (!Object.hasOwn(cfg, "application")) {
    return Object.hasOwn(cfg, "referencePolicy")
      ? "referencePolicy requires an explicit application"
      : null;
  }
  if (
    !plainRecord(application) ||
    !application ||
    !signedField(application, "contracts") ||
    !signedField(application, "domains") ||
    !distinctNames(application.contracts) ||
    !distinctNames(application.domains) ||
    application.domains.some((domain) => domain.includes("/"))
  ) {
    return "application must declare distinct non-empty contracts and slash-free domains";
  }
  const domains = new Set(application.domains);
  for (const key of cfg.scope) {
    const split = key.indexOf("/");
    if (
      split < 1 ||
      split === key.length - 1 ||
      !domains.has(key.slice(0, split))
    ) {
      return `scope key ${key} is not qualified by a declared domain`;
    }
  }
  if (Object.hasOwn(cfg, "referencePolicy")) {
    if (!plainRecord(referencePolicy) || !referencePolicy) {
      return "referencePolicy must be a plain domain-to-policy object";
    }
    for (const domain of Object.getOwnPropertyNames(referencePolicy)) {
      if (!signedField(referencePolicy, domain) || !domains.has(domain)) {
        return `invalid or unsigned referencePolicy for domain ${domain}`;
      }
      const policy = referencePolicy[domain];
      if (policy !== "migrated" && policy !== "referenced") {
        return `invalid referencePolicy for domain ${domain}`;
      }
    }
  }
  return null;
}
