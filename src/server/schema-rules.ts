// Проверка схем запросов при запуске сервера, см. docs/architecture.md.

/** Ключевые слова JSON Schema, которые читают правила и преобразование. */
export interface SchemaNode {
  type?: string | string[];
  $ref?: string;
  $defs?: Record<string, SchemaNode>;
  definitions?: Record<string, SchemaNode>;
  properties?: Record<string, SchemaNode>;
  patternProperties?: Record<string, SchemaNode>;
  dependentSchemas?: Record<string, SchemaNode>;
  additionalProperties?: boolean | SchemaNode;
  unevaluatedProperties?: boolean | SchemaNode;
  propertyNames?: SchemaNode;
  items?: SchemaNode | SchemaNode[];
  prefixItems?: SchemaNode[];
  additionalItems?: boolean | SchemaNode;
  unevaluatedItems?: boolean | SchemaNode;
  contains?: SchemaNode;
  anyOf?: SchemaNode[];
  allOf?: SchemaNode[];
  oneOf?: SchemaNode[];
  not?: SchemaNode;
  if?: SchemaNode;
  then?: SchemaNode;
  else?: SchemaNode;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
}

const MAPS = ['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas'] as const;
const SINGLE = [
  'additionalProperties',
  'unevaluatedProperties',
  'propertyNames',
  'additionalItems',
  'unevaluatedItems',
  'contains',
  'not',
  'if',
  'then',
  'else',
] as const;
const LISTS = ['items', 'prefixItems', 'anyOf', 'allOf', 'oneOf'] as const;

/** Бросает ошибку на первом нарушении. `part` — body, querystring, params или headers. */
export function assertSchemaRules(part: string, schema: unknown): void {
  const isHeaders = part === 'headers';
  const definitions = new Set<string>();
  const references: { name: string; path: string }[] = [];

  const fail = (path: string, problem: string): never => {
    throw new Error(`Схема "${path}": ${problem}`);
  };

  const walk = (value: unknown, path: string): void => {
    if (typeof value !== 'object' || value === null) return;
    const node = value as SchemaNode;
    const types = [node.type].flat();

    if (types.includes('object') || node.properties || node.patternProperties) {
      if (!isHeaders && node.additionalProperties === undefined) {
        fail(path, 'у объекта не задан additionalProperties (true, false или схема)');
      }
    }
    // Стандартные заголовки (host, user-agent и другие) запрещать нельзя.
    if (isHeaders) {
      for (const keyword of ['additionalProperties', 'unevaluatedProperties'] as const) {
        if (node[keyword] !== undefined && node[keyword] !== true) {
          fail(path, `${keyword} в headers может быть только true или отсутствовать`);
        }
      }
    }
    if (types.includes('integer')) {
      const lower = node.minimum ?? node.exclusiveMinimum;
      const upper = node.maximum ?? node.exclusiveMaximum;
      if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper)) {
        fail(path, 'целому числу нужны minimum и maximum в безопасном диапазоне (SafeInteger)');
      }
    }

    if (node.$ref !== undefined && node.$ref !== '#') {
      references.push({ name: node.$ref.replace(/^#\/(\$defs|definitions)\//, ''), path });
    }
    for (const name of Object.keys({ ...node.$defs, ...node.definitions })) definitions.add(name);

    for (const keyword of MAPS) {
      for (const [name, child] of Object.entries(node[keyword] ?? {})) walk(child, `${path}.${name}`);
    }
    for (const keyword of SINGLE) walk(node[keyword], `${path}.${keyword}`);
    for (const keyword of LISTS) {
      for (const [index, child] of [node[keyword] ?? []].flat().entries()) {
        walk(child, `${path}.${keyword}[${index}]`);
      }
    }
  };

  walk(schema, part);

  for (const { name, path } of references) {
    if (!definitions.has(name)) {
      fail(path, `ссылку $ref "${name}" нельзя проверить: определения нет внутри схемы`);
    }
  }
}
