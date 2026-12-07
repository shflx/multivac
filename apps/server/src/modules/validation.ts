import type { Static, TSchema } from 'typebox';
import { Compile, type Validator } from 'typebox/compile';
import { Check as FallbackCheck } from 'typebox/value';

const compiledValidators = new WeakMap<TSchema, Validator<Record<PropertyKey, TSchema>, TSchema>>();
const seenSchemas = new WeakSet<TSchema>();

/**
 * 复用 JIT 编译后的 TypeBox 校验器，保持与 `typebox/value` 的 Check 完全一致的语义：
 * - 首次遇到某 Schema 对象时先用解释校验，避免一次性动态 Schema 触发 `new Function` 编译开销；
 * - 第二次起编译并缓存为原生 JS 校验函数，消除热路径和逐行 SQLite 解码的 AST 解释开销。
 */
export function checkSchema<T extends TSchema>(schema: T, value: unknown): value is Static<T> {
  let validator = compiledValidators.get(schema);
  if (validator) return validator.Check(value);
  if (!seenSchemas.has(schema)) {
    seenSchemas.add(schema);
    return FallbackCheck(schema, value);
  }
  try {
    validator = Compile(schema);
    compiledValidators.set(schema, validator);
    return validator.Check(value);
  } catch {
    return FallbackCheck(schema, value);
  }
}
