// Makes any value safe and small enough to store. Logs must never contain
// passwords, tokens or photos.
const SECRET_KEY =
  /token|password|secret|authorization|cookie|datas|attachment|image|photo|avatar|iqama|passport|email|phone|mobile|bank|iban|salary/i;
const MAX_TEXT = 1000;
const MAX_ITEMS = 50;
const MAX_KEYS = 50;
const MAX_DEPTH = 5;
const MAX_JSON = 6000;

const clean = (value, depth) => {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > MAX_TEXT
      ? `${value.slice(0, MAX_TEXT)}...[${value.length} chars]`
      : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return String(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      code: value.code,
      message: clean(String(value.message), depth),
      stack: String(value.stack || '').slice(0, 2500),
    };
  }
  if (value instanceof Date) return String(value);
  if (depth >= MAX_DEPTH) return '[nested]';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map(v => clean(v, depth + 1));
    if (value.length > MAX_ITEMS) items.push(`[${value.length} items]`);
    return items;
  }
  const out = {};
  for (const key of Object.keys(value).slice(0, MAX_KEYS)) {
    const v = value[key];
    // Booleans such as "password_correct" are useful and not secret.
    if (SECRET_KEY.test(key) && v && typeof v !== 'boolean') {
      out[key] = '[hidden]';
    } else if (key === 'sub_employees' && Array.isArray(v)) {
      out[key] = `[${v.length} items]`;
    } else {
      out[key] = clean(v, depth + 1);
    }
  }
  return out;
};

export const toSafeJson = data => {
  try {
    const json = JSON.stringify(clean(data ?? {}, 0)) || '{}';
    return json.length > MAX_JSON
      ? JSON.stringify({ truncated: true, preview: json.slice(0, MAX_JSON) })
      : json;
  } catch (e) {
    return '{"unserializable":true}';
  }
};

// Login and refresh URLs carry the password and tokens in the query string.
export const safeUrl = url => String(url).split('?')[0];
