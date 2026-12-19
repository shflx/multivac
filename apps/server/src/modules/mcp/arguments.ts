import { IsDate, IsUri } from 'typebox/format';
import { McpError, mcpCanonical } from './mcp.js';

const numericBounds = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const;
const supported = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'minLength', 'maxLength',
  ...numericBounds, 'minItems', 'maxItems', 'anyOf', 'oneOf', 'allOf', '$defs', 'definitions', '$ref',
  'description', 'title', 'default', 'examples', '$schema', '$id', '$comment', 'deprecated', 'readOnly', 'writeOnly',
  'pattern', 'format',
]);

/** 放行白名单关键字与标准厂商扩展注解（x-*），拒绝未实现的校验约束。 */
function isSupportedKeyword(key: string): boolean {
  return supported.has(key) || key.startsWith('x-');
}

/** 仅解析根 Schema 内部的 JSON Pointer（#/...），拒绝外部 URI 与原型链访问。 */
function resolveLocalRef(root: Record<string, unknown>, ref: unknown): Record<string, unknown> {
  if (typeof ref !== 'string' || !ref.startsWith('#/') || ref.length > 512) invalid();
  const segments = ref.slice(2).split('/').map(segment => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
  let current: unknown = root;
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, segment)) invalid();
    current = (current as Record<string, unknown>)[segment];
  }
  if (!current || typeof current !== 'object' || Array.isArray(current)) invalid();
  return current as Record<string, unknown>;
}

/** 只允许单字符匹配项，且最多一处可变重复，避免多处重复组合回溯。无界重复须从字符串开头匹配。 */
function compilePattern(pattern: unknown): RegExp {
  if (typeof pattern !== 'string' || pattern.length > 256) invalid();
  const atom = /\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|\\[dDsSwW\\.^$*+?()[\]{}|/]|[^\\[\]{}()*+?|^$]/uy;
  const quantifier = /[?*+]|\{(\d{1,3})(?:(,)(\d{0,3}))?\}/y;
  const anchored = pattern.startsWith('^');
  let variable = false;
  let offset = anchored ? 1 : 0;
  while (offset < pattern.length && !(pattern[offset] === '$' && offset === pattern.length - 1)) {
    atom.lastIndex = offset;
    if (!atom.test(pattern)) invalid();
    offset = atom.lastIndex;
    quantifier.lastIndex = offset;
    const repeat = quantifier.exec(pattern);
    if (!repeat) continue;
    offset = quantifier.lastIndex;
    const [, lower, comma, upper] = repeat;
    const min = lower === undefined ? (repeat[0] === '+' ? 1 : 0) : Number(lower);
    let max = min;
    if (lower === undefined) max = repeat[0] === '?' ? 1 : Infinity;
    else if (comma) max = upper ? Number(upper) : Infinity;
    if (min > 128 || (max === Infinity ? !anchored : max > 128 || max < min)) invalid();
    if (min !== max) {
      if (variable) invalid();
      variable = true;
    }
  }
  try { return new RegExp(pattern, 'u'); }
  catch { invalid(); }
}

/** 有界 JSON Schema 子集。未实现的约束拒绝，不能把忽略约束当作参数通过。 */
export function validateMcpArguments(
  schema: Record<string, unknown>,
  value: unknown,
  options?: { maxValueBytes?: number; maxSchemaBytes?: number },
): void {
  const maxValueBytes = options?.maxValueBytes ?? 64000;
  const maxSchemaBytes = options?.maxSchemaBytes ?? 64000;
  if (Buffer.byteLength(mcpCanonical(value)) > maxValueBytes || Buffer.byteLength(mcpCanonical(schema)) > maxSchemaBytes) invalid();
  let schemas = 0;
  const patterns = new WeakMap<object, RegExp>();
  const refs = new WeakMap<object, Record<string, unknown>>();
  const inspected = new WeakSet<object>();
  function inspect(rule: unknown, depth: number): void {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) invalid();
    if (inspected.has(rule)) return;
    if (++schemas > 1024 || depth > 24) invalid();
    inspected.add(rule);
    const s = rule as Record<string, unknown>;
    if (Object.keys(s).some(key => !isSupportedKeyword(key))) invalid();
    for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems', ...numericBounds])
      if (s[key] !== undefined && (typeof s[key] !== 'number' || !Number.isFinite(s[key]))) invalid();
    if (s.pattern !== undefined) patterns.set(s, compilePattern(s.pattern));
    if (s.format !== undefined && typeof s.format !== 'string') invalid();
    for (const key of ['$defs', 'definitions']) if (s[key] !== undefined) {
      if (!s[key] || typeof s[key] !== 'object' || Array.isArray(s[key])) invalid();
      for (const def of Object.values(s[key] as Record<string, unknown>)) inspect(def, depth + 1);
    }
    if (s.$ref !== undefined) {
      const target = resolveLocalRef(schema, s.$ref);
      refs.set(s, target);
      inspect(target, depth + 1);
    }
    if (s.properties !== undefined) {
      if (!s.properties || typeof s.properties !== 'object' || Array.isArray(s.properties)) invalid();
      for (const field of Object.values(s.properties)) inspect(field, depth + 1);
    }
    for (const key of ['anyOf', 'oneOf', 'allOf']) if (s[key] !== undefined) {
      if (!Array.isArray(s[key]) || !(s[key] as unknown[]).length) invalid();
      for (const alternative of s[key] as unknown[]) inspect(alternative, depth + 1);
    }
    if (s.items !== undefined) inspect(s.items, depth + 1);
    if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean') inspect(s.additionalProperties, depth + 1);
  }
  inspect(schema, 0);
  let visited = 0;
  function check(rule: unknown, input: unknown, depth: number): boolean {
    if (++visited > 4096 || depth > 24 || !rule || typeof rule !== 'object' || Array.isArray(rule)) invalid();
    const s = rule as Record<string, unknown>;
    if (Object.keys(s).some(key => !isSupportedKeyword(key))) invalid();
    const refTarget = refs.get(s);
    if (refTarget && !check(refTarget, input, depth + 1)) return false;
    if (s.allOf !== undefined) { if (!Array.isArray(s.allOf) || !s.allOf.every(item => check(item, input, depth + 1))) return false; }
    if (s.anyOf !== undefined) { if (!Array.isArray(s.anyOf) || !s.anyOf.some(item => check(item, input, depth + 1))) return false; }
    if (s.oneOf !== undefined) { if (!Array.isArray(s.oneOf) || s.oneOf.filter(item => check(item, input, depth + 1)).length !== 1) return false; }
    if (s.enum !== undefined && (!Array.isArray(s.enum) || !s.enum.some(item => mcpCanonical(item) === mcpCanonical(input)))) return false;
    if (Object.hasOwn(s, 'const') && mcpCanonical(s.const) !== mcpCanonical(input)) return false;
    const actual = input === null ? 'null' : Array.isArray(input) ? 'array' : typeof input;
    if (s.type !== undefined) {
      const types = Array.isArray(s.type) ? s.type : [s.type];
      if (!types.every(type => ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(String(type)))) invalid();
      if (!types.includes(actual) && !(types.includes('integer') && typeof input === 'number' && Number.isInteger(input))) return false;
    }
    if (typeof input === 'string') {
      const length = [...input].length;
      if (s.minLength !== undefined && length < Number(s.minLength) || s.maxLength !== undefined && length > Number(s.maxLength)) return false;
      const pattern = patterns.get(s);
      if (pattern) {
        if (input.length > 4096) invalid();
        if (!pattern.test(input)) return false;
      }
      // 常用格式 date 和 uri 参与校验，其他格式按注解处理。
      if (s.format === 'date' && !IsDate(input) || s.format === 'uri' && !IsUri(input)) return false;
    }
    if (typeof input === 'number' && (
      s.minimum !== undefined && input < Number(s.minimum) || s.maximum !== undefined && input > Number(s.maximum) ||
      s.exclusiveMinimum !== undefined && input <= Number(s.exclusiveMinimum) ||
      s.exclusiveMaximum !== undefined && input >= Number(s.exclusiveMaximum)
    )) return false;
    if (Array.isArray(input)) {
      if (s.minItems !== undefined && input.length < Number(s.minItems) || s.maxItems !== undefined && input.length > Number(s.maxItems)) return false;
      if (s.items !== undefined && !input.every(item => check(s.items, item, depth + 1))) return false;
    }
    if (actual === 'object') {
      const object = input as Record<string, unknown>;
      if (Object.keys(object).length > 128) return false;
      const properties = s.properties ?? {};
      if (!properties || typeof properties !== 'object' || Array.isArray(properties)) invalid();
      const props = properties as Record<string, unknown>;
      if (s.required !== undefined && (!Array.isArray(s.required) || !s.required.every(key => typeof key === 'string' && Object.hasOwn(object, key)))) return false;
      for (const [key, field] of Object.entries(object)) {
        if (Object.hasOwn(props, key)) { if (!check(props[key], field, depth + 1)) return false; }
        else if (s.additionalProperties === false) return false;
        else if (s.additionalProperties && typeof s.additionalProperties === 'object' && !check(s.additionalProperties, field, depth + 1)) return false;
      }
    }
    return true;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !check(schema, value, 0))
    throw new McpError('invalid-config', 'MCP 工具参数不符合当前 Schema。', 400);
}
function invalid(): never { throw new McpError('invalid-config', 'MCP 参数或 Schema 超过支持范围；未执行。', 400); }
