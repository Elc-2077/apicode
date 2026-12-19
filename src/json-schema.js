/**
 * 轻量 JSON Schema 校验器（用于 -p 模式 --json-schema 结构化输出校验）。
 * 支持：type（含数组联合）、required、properties、additionalProperties、items、
 *       enum、const、minimum/maximum、minLength/maxLength、pattern、minItems/maxItems。
 * 不追求完整 draft 2020-12，但覆盖常用子集；未知关键字忽略。
 */

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function matchesType(v, t) {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  if (t === 'integer') return actual === 'integer';
  return actual === t;
}

function validate(value, schema, path = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(t => matchesType(value, t))) {
      errors.push(`${path}: 期望类型 ${types.join('|')}，实际为 ${typeOf(value)}`);
      return errors; // 类型不对，后续约束无意义
    }
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errors.push(`${path}: 必须等于 ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(e => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${path}: 必须是 ${schema.enum.map(e => JSON.stringify(e)).join(' / ')} 之一`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: 不能小于 ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path}: 不能大于 ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) errors.push(`${path}: 必须大于 ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) errors.push(`${path}: 必须小于 ${schema.exclusiveMaximum}`);
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${path}: 长度不能小于 ${schema.minLength}`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errors.push(`${path}: 长度不能大于 ${schema.maxLength}`);
    if (schema.pattern) {
      try { if (!new RegExp(schema.pattern).test(value)) errors.push(`${path}: 不匹配 pattern ${schema.pattern}`); } catch (e) { /* 非法模式忽略 */ }
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${path}: 元素个数不能少于 ${schema.minItems}`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${path}: 元素个数不能多于 ${schema.maxItems}`);
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, i) => errors.push(...validate(item, schema.items, `${path}[${i}]`)));
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties || {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!(key in value)) errors.push(`${path}: 缺少必填字段 "${key}"`);
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) errors.push(...validate(v, props[k], `${path}.${k}`));
      else if (schema.additionalProperties === false) errors.push(`${path}: 不允许出现额外字段 "${k}"`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') errors.push(...validate(v, schema.additionalProperties, `${path}.${k}`));
    }
  }
  return errors;
}

function isValid(value, schema) {
  return validate(value, schema).length === 0;
}

/** 从模型文本中提取 JSON（去掉 ```json 围栏；若整段不是 JSON，尝试找第一个 { 或 [ 到最后一个 } 或 ]） */
function extractJson(text) {
  const s = String(text == null ? '' : text).trim();
  const fence = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(s);
  const candidates = [];
  if (fence) candidates.push(fence[1].trim());
  candidates.push(s);
  const firstObj = s.indexOf('{'), firstArr = s.indexOf('[');
  const start = firstObj < 0 ? firstArr : (firstArr < 0 ? firstObj : Math.min(firstObj, firstArr));
  if (start >= 0) {
    const endObj = s.lastIndexOf('}'), endArr = s.lastIndexOf(']');
    const end = Math.max(endObj, endArr);
    if (end > start) candidates.push(s.slice(start, end + 1));
  }
  for (const c of candidates) {
    try { return { ok: true, value: JSON.parse(c) }; } catch (e) { /* try next */ }
  }
  return { ok: false, error: '输出中未找到合法 JSON' };
}

module.exports = { validate, isValid, extractJson, typeOf };
