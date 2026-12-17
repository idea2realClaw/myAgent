// ============================================================
// Text Encoding Utilities — 共享编码卫生模块
// ------------------------------------------------------------
// 根治「UTF-8 字节被按 Latin-1 / Windows-1252 误解码」的乱码：
//   æŸ¥çœ‹ → 查看     Ã© → é     â€œ → “     â€¦ → …
//
// 导出（调用方）：
//   sanitizeText(text, opts)  飞书出站/入站、工具文本清洗
//   analyzeText(text)         体检：统计可疑乱码特征数量
//   splitText(text, limit)    按上限切分长消息（飞书 4000 字限制）
//   sanitizeDeep(value)       递归清洗工具返回值（tool-executor）
// ============================================================

// Windows-1252 在 0x80–0x9F 区间与 Latin-1 不同，需显式映射回原始字节。
const CP1252_TO_BYTE = Object.freeze({
  '\u20AC': 0x80, // €
  '\u201A': 0x82, // ‚
  '\u0192': 0x83, // ƒ
  '\u201E': 0x84, // „
  '\u2026': 0x85, // …
  '\u2020': 0x86, // †
  '\u2021': 0x87, // ‡
  '\u02C6': 0x88, // ˆ
  '\u2030': 0x89, // ‰
  '\u0160': 0x8A, // Š
  '\u2039': 0x8B, // ‹
  '\u0152': 0x8C, // Œ
  '\u017D': 0x8E, // Ž
  '\u2018': 0x91, // ‘
  '\u2019': 0x92, // ’
  '\u201C': 0x93, // “
  '\u201D': 0x94, // ”
  '\u2022': 0x95, // •
  '\u2013': 0x96, // –
  '\u2014': 0x97, // —
  '\u02DC': 0x98, // ˜
  '\u2122': 0x99, // ™
  '\u0161': 0x9A, // š
  '\u203A': 0x9B, // ›
  '\u0153': 0x9C, // œ
  '\u017E': 0x9E, // ž
  '\u0178': 0x9F, // Ÿ
});

// 可疑乱码片段：Latin-1 高位区 + CP1252 特殊符号。
const SUSPECT_RE = /[\u0080-\u00FF\u0152-\u0178\u0192\u02C6\u02DC\u2013-\u201E\u2020-\u2022\u2026\u2030\u2039\u203A\u20AC\u2122]+/g;

function latinCharToByte(ch) {
  const cp = ch.codePointAt(0);
  if (cp >= 0x00 && cp <= 0xFF) return cp; // Latin-1 直接对应
  const mapped = CP1252_TO_BYTE[ch];
  return typeof mapped === 'number' ? mapped : -1;
}

// 尝试把一段可疑字符还原：取回原始字节，再按 UTF-8 解码。
// 若解码出现替换符（说明原本是正常的 Latin 文本，如 café），保留原文。
function repairSegment(seg) {
  if (seg.length < 2) return seg;
  const bytes = [];
  for (const ch of seg) {
    const b = latinCharToByte(ch);
    if (b < 0) return seg;
    bytes.push(b);
  }
  const decoded = Buffer.from(bytes).toString('utf8');
  if (decoded.indexOf('\uFFFD') >= 0) return seg;
  return decoded;
}

/** 清洗单段文本，把误解码的乱码还原成正确 UTF-8。 */
export function sanitizeText(text, opts = {}) {
  let s = typeof text === 'string' ? text : String(text ?? '');
  if (!s) return s;
  s = s.replace(SUSPECT_RE, repairSegment);
  if (opts.collapseBlankLines) s = s.replace(/\n{3,}/g, '\n\n');
  return s;
}

/** 体检：返回可疑乱码片段数与替换符数量，用于出站告警。 */
export function analyzeText(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (!s) return { mojibake: 0, replacement: 0 };
  const hits = s.match(SUSPECT_RE) || [];
  let mojibake = 0;
  for (const seg of hits) {
    if (seg.length >= 2 && repairSegment(seg) !== seg) mojibake++;
  }
  const replacement = (s.match(/\uFFFD/g) || []).length;
  return { mojibake, replacement };
}

/** 按字符数切分长文本，优先在换行/句号/空格处断开。 */
export function splitText(text, limit = 3500) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (!s) return [];
  if (s.length <= limit) return [s];
  const parts = [];
  let rest = s;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit - 1);
    if (cut < limit * 0.5) cut = rest.lastIndexOf('。', limit - 1);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit - 1);
    if (cut < limit * 0.5) cut = limit;
    parts.push(rest.slice(0, cut + 1).trimEnd());
    rest = rest.slice(cut + 1);
  }
  if (rest.length) parts.push(rest);
  return parts.filter((p) => p.length > 0);
}

/** 递归清洗任意结构（工具返回值）：字符串原地修复，数组/普通对象保持结构。 */
export function sanitizeDeep(value, seen) {
  if (typeof value === 'string') return sanitizeText(value);
  if (!value || typeof value !== 'object') return value;
  const isArray = Array.isArray(value);
  // Date / Buffer / 类实例等非普通对象原样保留，避免破坏 JSON.stringify 语义
  // 注意：数组原型是 Array.prototype，必须先放行再判断普通对象
  if (!isArray) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
  }
  seen = seen || new WeakSet();
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (isArray) return value.map((v) => sanitizeDeep(v, seen));
  const out = {};
  for (const key of Object.keys(value)) out[key] = sanitizeDeep(value[key], seen);
  return out;
}

export default { sanitizeText, analyzeText, splitText, sanitizeDeep };
