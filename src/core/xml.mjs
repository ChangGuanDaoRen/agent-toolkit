// 极简 XML 扫描：只做「按标签切块 + 取属性 + 取文本」这几件事，不建 DOM。
// 为什么不引 XML 库：docx/xlsx 的正文结构很规矩，需要的是几个确定的标签，
// 一个几百行的扫描器足够，还能显式控制「遇到不认识的结构要报 warning」。
//
// 返回一串事件：{ type: 'open'|'close'|'text'|'self', name, attrs, text }
// 只处理元素与文本，不处理 DTD / 命名空间前缀解析（前缀原样保留在 name 里，如 w:p）。

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return Object.hasOwn(ENTITIES, body) ? ENTITIES[body] : whole;
  });
}

/** 解析一段属性串：a="1" b='2' c=3 */
export function parseAttrs(raw) {
  const attrs = {};
  const regex = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match;
  while ((match = regex.exec(raw)) !== null) {
    attrs[match[1]] = decodeEntities(match[3] ?? match[4] ?? match[5] ?? '');
  }
  return attrs;
}

/** 扫描整段 XML，产出事件。遇到自闭合标签产 'self'。 */
export function* scanXml(xml) {
  const text = String(xml ?? '');
  let index = 0;
  while (index < text.length) {
    const lt = text.indexOf('<', index);
    if (lt < 0) {
      const tail = text.slice(index);
      if (tail) yield { type: 'text', text: decodeEntities(tail) };
      return;
    }
    if (lt > index) {
      const chunk = text.slice(index, lt);
      if (chunk) yield { type: 'text', text: decodeEntities(chunk) };
    }
    // 注释、PI、CDATA 一律跳过（正文里不会带要用的数据）
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      index = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      const body = end < 0 ? text.slice(lt + 9) : text.slice(lt + 9, end);
      yield { type: 'text', text: body };
      index = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      index = end < 0 ? text.length : end + 2;
      continue;
    }
    if (text.startsWith('<!', lt)) {
      const end = text.indexOf('>', lt + 2);
      index = end < 0 ? text.length : end + 1;
      continue;
    }
    const gt = findTagEnd(text, lt + 1);
    if (gt < 0) {
      // 半个标签：当作文本，别把整篇吞掉
      yield { type: 'text', text: text.slice(lt) };
      return;
    }
    const inner = text.slice(lt + 1, gt);
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1) : inner;
    if (body.startsWith('/')) {
      yield { type: 'close', name: body.slice(1).trim() };
    } else {
      const space = body.search(/\s/);
      const name = space < 0 ? body : body.slice(0, space);
      const attrs = space < 0 ? {} : parseAttrs(body.slice(space));
      yield { type: selfClosing ? 'self' : 'open', name, attrs };
    }
    index = gt + 1;
  }
}

/** 找标签的结束 >，跳过引号里的内容。 */
function findTagEnd(text, from) {
  let quote = null;
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '>') return i;
  }
  return -1;
}
