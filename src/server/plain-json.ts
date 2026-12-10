// Данные, которые JSON.stringify передаст без изменений.

interface Problem {
  /** Ключи от места ошибки к корню: путь собирается только при отказе. */
  keys: (string | number)[];
  reason: string;
}

const problem = (reason: string): Problem => ({ keys: [], reason });

const at = (found: Problem, key: string | number): Problem => {
  found.keys.push(key);
  return found;
};

function visit(value: unknown, ancestors: Set<object>): Problem | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? undefined : problem('NaN или Infinity');
  }
  if (typeof value !== 'object') return problem(`тип ${typeof value} в JSON не передаётся`);
  if (ancestors.has(value)) return problem('циклическая ссылка');

  const isArray = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  const isPlain = isArray
    ? prototype === Array.prototype
    : prototype === Object.prototype || prototype === null;
  if (!isPlain) return problem('не простой объект или массив');
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return problem('toJSON изменил бы значение');
  }

  ancestors.add(value);
  const names = isArray ? undefined : Object.getOwnPropertyNames(value);
  const length = names ? names.length : (value as unknown[]).length;
  for (let index = 0; index < length; index += 1) {
    const key = names ? names[index] : index;
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property) return at(problem('пропуск в массиве'), key);
    if (property.get || property.set) return at(problem('геттер или сеттер'), key);
    if (!property.enumerable) return at(problem('скрытое свойство не попадёт в JSON'), key);
    const item: unknown = property.value;
    if (item === undefined && names) continue;
    const found = visit(item, ancestors);
    if (found) return at(found, key);
  }
  ancestors.delete(value);
  return undefined;
}

/**
 * Первое место, где сериализация изменила бы или потеряла значение, иначе undefined.
 * Свойство со значением undefined допускается: это отсутствующее необязательное поле.
 */
export function findNonJson(root: unknown): string | undefined {
  const found = visit(root, new Set());
  return found && `/${found.keys.reverse().join('/')}: ${found.reason}`;
}
