/**
 * A small JSON Schema (draft 2020-12) checker for the keywords ci-brake's own
 * schemas use. Test-only: the package has no runtime dependencies, and this is
 * enough to prove the schemas agree with the validator and the reports.
 */
type Schema = Record<string, unknown> | boolean;

const SUPPORTED = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'title',
  'description',
  'type',
  'const',
  'enum',
  'properties',
  'required',
  'additionalProperties',
  'propertyNames',
  'minProperties',
  'items',
  'minItems',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'minLength',
  'pattern',
  'allOf',
  'anyOf',
  'not',
  'if',
  'then',
]);

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function hasType(v: unknown, t: string): boolean {
  if (t === 'integer') return typeof v === 'number' && Number.isInteger(v);
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  return typeOf(v) === t;
}

export function validateJson(root: Record<string, unknown>, value: unknown): string[] {
  const defs = (root['$defs'] ?? {}) as Record<string, Schema>;

  const errorsOf = (schema: Schema, v: unknown, path: string): string[] => {
    const errors: string[] = [];
    check(schema, v, path, errors);
    return errors;
  };

  const check = (schema: Schema, v: unknown, path: string, errors: string[]): void => {
    if (schema === true) return;
    if (schema === false) {
      errors.push(`${path}: not allowed`);
      return;
    }
    for (const k of Object.keys(schema)) {
      if (!SUPPORTED.has(k)) throw new Error(`schema keyword ${k} at ${path} is not supported by the test checker`);
    }
    if (typeof schema['$ref'] === 'string') {
      const target = defs[schema['$ref'].replace('#/$defs/', '')];
      if (target === undefined) throw new Error(`unresolved $ref ${schema['$ref']}`);
      check(target, v, path, errors);
    }
    const type = schema['type'];
    if (type !== undefined) {
      const types = Array.isArray(type) ? (type as string[]) : [type as string];
      if (!types.some((t) => hasType(v, t))) {
        errors.push(`${path}: expected ${types.join(' or ')}`);
        return;
      }
    }
    if ('const' in schema && JSON.stringify(schema['const']) !== JSON.stringify(v)) errors.push(`${path}: expected const`);
    if (Array.isArray(schema['enum']) && !schema['enum'].some((e) => JSON.stringify(e) === JSON.stringify(v))) {
      errors.push(`${path}: not in enum (${JSON.stringify(v)})`);
    }
    if (typeof v === 'number') {
      if (typeof schema['minimum'] === 'number' && v < schema['minimum']) errors.push(`${path}: below minimum`);
      if (typeof schema['maximum'] === 'number' && v > schema['maximum']) errors.push(`${path}: above maximum`);
      if (typeof schema['exclusiveMinimum'] === 'number' && v <= schema['exclusiveMinimum']) {
        errors.push(`${path}: not above exclusiveMinimum`);
      }
    }
    if (typeof v === 'string') {
      if (typeof schema['minLength'] === 'number' && v.length < schema['minLength']) errors.push(`${path}: too short`);
      if (typeof schema['pattern'] === 'string' && !new RegExp(schema['pattern'], 'u').test(v)) {
        errors.push(`${path}: does not match ${schema['pattern']}`);
      }
    }
    if (Array.isArray(v)) {
      if (typeof schema['minItems'] === 'number' && v.length < schema['minItems']) errors.push(`${path}: too few items`);
      if (schema['items'] !== undefined) v.forEach((item, i) => check(schema['items'] as Schema, item, `${path}[${i}]`, errors));
    }
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const props = (schema['properties'] ?? {}) as Record<string, Schema>;
      for (const r of (schema['required'] ?? []) as string[]) {
        if (!(r in o)) errors.push(`${path}.${r}: required`);
      }
      if (typeof schema['minProperties'] === 'number' && Object.keys(o).length < schema['minProperties']) {
        errors.push(`${path}: too few properties`);
      }
      for (const [k, item] of Object.entries(o)) {
        if (schema['propertyNames'] !== undefined) check(schema['propertyNames'] as Schema, k, `${path}{${k}}`, errors);
        const sub = props[k];
        if (sub !== undefined) check(sub, item, `${path}.${k}`, errors);
        else if (schema['additionalProperties'] !== undefined) {
          check(schema['additionalProperties'] as Schema, item, `${path}.${k}`, errors);
        }
      }
    }
    for (const sub of (schema['allOf'] ?? []) as Schema[]) check(sub, v, path, errors);
    if (Array.isArray(schema['anyOf']) && !(schema['anyOf'] as Schema[]).some((sub) => errorsOf(sub, v, path).length === 0)) {
      errors.push(`${path}: matches no anyOf branch`);
    }
    if (schema['not'] !== undefined && errorsOf(schema['not'] as Schema, v, path).length === 0) {
      errors.push(`${path}: matches a forbidden schema`);
    }
    if (schema['if'] !== undefined && schema['then'] !== undefined && errorsOf(schema['if'] as Schema, v, path).length === 0) {
      check(schema['then'] as Schema, v, path, errors);
    }
  };

  return errorsOf(root, value, '$');
}

/**
 * Every object location in a schema and the keys it declares, keyed like
 * CONFIG_SHAPE (`a.b`, `[]` for array items). Open maps are listed with no keys.
 */
export function schemaShape(root: Record<string, unknown>): Record<string, string[]> {
  const defs = (root['$defs'] ?? {}) as Record<string, Record<string, unknown>>;
  const out: Record<string, string[]> = {};
  const resolve = (s: Record<string, unknown>): Record<string, unknown> =>
    typeof s['$ref'] === 'string' ? resolve(defs[s['$ref'].replace('#/$defs/', '')] ?? {}) : s;
  const walk = (schema: Record<string, unknown>, path: string) => {
    const s = resolve(schema);
    if (s['properties']) {
      const props = s['properties'] as Record<string, Record<string, unknown>>;
      out[path] = Object.keys(props);
      for (const [k, sub] of Object.entries(props)) walk(sub, path === '' ? k : `${path}.${k}`);
    } else if (s['type'] === 'object') {
      out[path] = [];
    }
    if (s['items']) walk(s['items'] as Record<string, unknown>, `${path}[]`);
  };
  walk(root, '');
  return out;
}
