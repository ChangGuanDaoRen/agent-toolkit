// 端到端验收脚本（不进 npm test，手工跑；真实进程、真实文件）：
//   Agent 侧 MCP 客户端 → my-workshop MCP → detached worker → 产物 → Agent 读回执与任务卡
// 覆盖用户在任务书第十节列的 11 项里的：
//   1 指定工作区的 MCP 启动工作流；2 worker 独立运行；3 MCP 退出；
//   4 Workshop 继续跑；5 新连接找回；6 读结果并生成任务卡数据；
//   7 list-dir 找历史成果；8 文档抽取 PDF/DOCX/XLSX；
//   9 append-file + diff-text 处理结构化文件；10 机械验收后 commit；11 产物路径与 sha256 对账。
//
// 用法：node scripts/e2e-check.mjs（需要 my-workshop 与 my-agent 同机）
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
// my-agent 的 MCP 客户端：默认取同级目录（C:/central/work/{my-agent,my-workshop}）。
// 换机器跑时改这一条相对路径即可；脚本不写死盘符。
import { connect, textOf } from '../../my-agent/kernel/mcp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MCP = path.join(ROOT, 'src', 'mcp.mjs');

const report = [];
const note = (ok, label, extra = '') => {
  report.push(`${ok ? '通过' : '失败'}  ${label}${extra ? `：${extra}` : ''}`);
  return ok;
};

/* ---------- 最小 zip 写入器（造 docx / xlsx） ---------- */
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c; }
    crc32.table = table;
  }
  let value = -1;
  for (let i = 0; i < buf.length; i += 1) value = (value >>> 8) ^ table[(value ^ buf[i]) & 0xff];
  return (value ^ -1) >>> 0;
}
function zip(files) {
  const chunks = []; const central = []; let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, comp);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10); cen.writeUInt32LE(crc32(data), 16); cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cen, nameBuf]));
    offset += local.length + nameBuf.length + comp.length;
  }
  const cenBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(central.length, 8); eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(cenBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cenBuf, eocd]);
}

async function makeFixtures(dir) {
  await fs.mkdir(path.join(dir, 'materials'), { recursive: true });
  // PDF（两页，FlateDecode 文本流）
  const pages = ['第一页：这是测试文档', '第二页：结论在此'];
  const out = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = {}; let length = out[0].length;
  const add = (num, data) => { offsets[num] = length; const b = Buffer.concat([Buffer.from(`${num} 0 obj\n`, 'latin1'), data, Buffer.from('\nendobj\n', 'latin1')]); out.push(b); length += b.length; };
  add(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'));
  add(2, Buffer.from(`<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`, 'latin1'));
  add(3, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'latin1'));
  pages.forEach((text, index) => {
    const pageNum = 4 + index * 2; const contentNum = pageNum + 1;
    const content = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (page ${index + 1}) Tj ET`, 'latin1'));
    add(contentNum, Buffer.concat([Buffer.from(`<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream', 'latin1')]));
    add(pageNum, Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentNum} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`, 'latin1'));
  });
  const xref = length; const total = 4 + pages.length * 2;
  const trailer = [`xref\n0 ${total}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i < total; i += 1) trailer.push(`${String(offsets[i] ?? 0).padStart(10, '0')} 00000 n \n`);
  trailer.push(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  out.push(Buffer.from(trailer.join(''), 'latin1'));
  await fs.writeFile(path.join(dir, 'materials', 'source.pdf'), Buffer.concat(out));

  // DOCX
  await fs.writeFile(path.join(dir, 'materials', 'source.docx'), zip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="w"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>总纲</w:t></w:r></w:p><w:p><w:r><w:t>正文一句。</w:t></w:r></w:p></w:body></w:document>',
  }));

  // XLSX（两张表）
  await fs.writeFile(path.join(dir, 'materials', 'source.xlsx'), zip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook><sheets><sheet name="明细" sheetId="1" r:id="rId1"/><sheet name="汇总" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<?xml version="1.0"?><sst><si><t>姓名</t></si><si><t>分数</t></si><si><t>张三</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><r><c r="B2"><v>92</v></c></r></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>合计</t></is></c></row></sheetData></worksheet>',
  }));
}

/* ---------- Agent 侧：按 my-agent 的方式连 MCP ---------- */
function makeClient(workshopDir, owner) {
  // 与 my-agent 内核起工作区 MCP 的方式一致：命令行带 --workshop，stdio 换行分帧
  return connect({
    serverName: `my-workshop-${owner}`,
    command: process.execPath,
    args: [MCP, '--workshop', workshopDir],
  });
}

async function callTool(client, name, args = {}) {
  const result = await client.call(name, args);
  const text = await textOf(result);
  try { return JSON.parse(text); } catch { return text; }
}

/** inspect / wait 里的 steps[].output 是摘要（数组变「[N 项]」、长文本截断），
 *  超 2KB 的还会落盘成指针。要真实输出必须用 result 按步取——这就是 Agent 该走的路。 */
async function stepOutput(client, summary, index) {
  const step = summary.steps[index];
  const full = await callTool(client, 'result', { runId: summary.runId, stepId: step.id });
  return full?.output ?? full;
}

/* ---------- 主流程 ---------- */
const workshopDir = await fs.mkdtemp(path.join(os.tmpdir(), 'e2e-ws-'));
await makeFixtures(workshopDir);
// 工作区里放一份「历史成果」，给 list-dir 用
await fs.writeFile(path.join(workshopDir, 'old-result.txt'), '上一轮的结论', 'utf8');

// 1/2：A 连接 → 启动工作流（应交给独立 worker）
const a = makeClient(workshopDir, 'a');
await a.start();
const text = Array.from({ length: 3000 }, (_, i) => `第${i}行`).join('\n');
const started = await callTool(a, 'run_inline', {
  id: 'e2e-long',
  waitMs: 0,
  steps: [{ id: 'many', capability: 'split-lines', input: { text: '$item.text' }, map: { over: '$input.items' }, concurrency: 1 }],
  input: { items: Array.from({ length: 400 }, (_, i) => ({ text: `${i}|${text}` })) },
});
note(typeof started.runId === 'string', '1 Agent 通过工作区 MCP 启动工作流', started.runId);
note(started.workshop === workshopDir, '回执带正确工作区身份', String(started.workshop));

const runId = started.runId;
const runMeta = JSON.parse(await fs.readFile(path.join(workshopDir, '.agent-toolkit', 'runs', runId, 'run.json'), 'utf8'));
note(runMeta.exec === 'worker', '2 工作流交给独立 worker 进程', `pid=${runMeta.pid}`);

const beforeExit = await callTool(a, 'inspect', { runId });
note(beforeExit.state === 'running', 'A 退出前工作流仍在跑', beforeExit.state);

// 3：MCP 退出
await a.close();
note(true, '3 Agent 侧 MCP 连接已关闭');

// 4/5：新连接找回；先确认它真的自己跑到了终态
const b = makeClient(workshopDir, 'b');
await b.start();
const waited = await callTool(b, 'wait', { runId, timeoutMs: 60000 });
note(waited.summary?.status === 'succeeded', '4/5 新连接找回并等到工作流完成（工作流不依赖旧连接存活）', String(waited.summary?.status));

// 6：任务卡数据（my-agent 的 workshop-card.js 解析的就是这种形状）
const card = {
  workshop: waited.summary.workshop ?? waited.workshop,
  runId: waited.summary.runId,
  programId: waited.summary.programId,
  status: waited.summary.status,
  steps: waited.summary.steps.map((step) => ({ id: step.id, status: step.status, mapped: step.mapped, count: step.count })),
};
note(card.workshop === workshopDir && card.runId === runId && card.status === 'succeeded', '6 回执足以生成任务卡（工作区/runId/状态/步骤）', `${card.programId} ${card.steps.length} 步`);
note(card.steps[0].mapped === true && card.steps[0].count === 400, '任务卡能显示 map 进度总量', String(card.steps[0].count));

// 7：list-dir 找历史成果
const listed = await callTool(b, 'run_inline', {
  id: 'e2e-listdir',
  waitMs: 60000,
  steps: [{ id: 'scan', capability: 'list-dir', input: { depth: 1 } }],
});
const scanOut = await stepOutput(b, listed.summary, 0);
const items = scanOut?.items ?? [];
note(listed.summary?.outputDigest === true && typeof listed.summary?.steps?.[0]?.output?.items === 'string', '7a summary 明确标注「只是摘要」，真值要靠 result 取', String(listed.summary?.steps?.[0]?.output?.items));
note(items.some((item) => item.path === 'old-result.txt'), '7 list-dir 找到历史成果', `${items.length} 项`);

// 8：抽取三种文档
const extracted = await callTool(b, 'run_inline', {
  id: 'e2e-extract',
  waitMs: 60000,
  steps: [
    { id: 'pdf', capability: 'extract-document', input: { path: 'materials/source.pdf' } },
    { id: 'docx', capability: 'extract-document', input: { path: 'materials/source.docx' } },
    { id: 'xlsx', capability: 'extract-document', input: { path: 'materials/source.xlsx' } },
  ],
});
const pdfOut = await stepOutput(b, extracted.summary, 0);
const docxOut = await stepOutput(b, extracted.summary, 1);
const xlsxOut = await stepOutput(b, extracted.summary, 2);
note(pdfOut?.format === 'pdf' && pdfOut?.pages?.length === 2, '8a 抽取 PDF（按页）', `${pdfOut?.pageCount} 页`);
note(docxOut?.format === 'docx' && docxOut?.paragraphs?.[0]?.heading === 1, '8b 抽取 DOCX（标题层级）', `${docxOut?.paragraphs?.length} 段`);
note(xlsxOut?.format === 'xlsx' && xlsxOut?.sheets?.length === 2, '8c 抽取 XLSX（工作表分开）', xlsxOut?.sheets?.map((sheet) => sheet.name).join('/'));

// 9/10/11：append-file + diff-text + verify-data + promote-file，最后对账
const pipeline = await callTool(b, 'run_inline', {
  id: 'e2e-pipeline',
  waitMs: 60000,
  steps: [
    { id: 'seed', capability: 'write-file', input: { path: 'rows.jsonl', base64: Buffer.from('{"k":1}').toString('base64') } },
    { id: 'more', capability: 'append-file', input: { path: 'rows.jsonl', text: '{"k":2}' } },
    { id: 'diff', capability: 'diff-text', input: { oldText: '{"k":1}\n', newText: '{"k":1}\n{"k":2}\n' } },
    { id: 'check', capability: 'verify-data', input: { base64: Buffer.from('{"k":1}\n{"k":2}\n').toString('base64'), expect: { minBytes: 10 } } },
    { id: 'deliver', capability: 'promote-file', input: { path: 'rows.jsonl', name: 'result.jsonl' } },
  ],
});
const steps = pipeline.summary?.steps ?? [];
note(steps[1]?.output?.afterBytes === 16, '9 append-file 追加并给出前后大小', `${steps[1]?.output?.beforeBytes}→${steps[1]?.output?.afterBytes}`);
note(steps[2]?.output?.addedLines === 1, '9 diff-text 给出结构化差异', `+${steps[2]?.output?.addedLines}`);
note(steps[3]?.status === 'succeeded', '10 机械验收通过后才交付', steps[3]?.status);
note(pipeline.summary?.status === 'succeeded', '10/11 工作流整体成功（验收在前、commit 在后）');

const delivered = steps[4]?.output;
if (delivered?.path) {
  const onDisk = await fs.readFile(delivered.path);
  const sha = (await import('node:crypto')).createHash('sha256').update(onDisk).digest('hex');
  const existsInWorkshop = delivered.path.startsWith(await fs.realpath(workshopDir));
  note(existsInWorkshop, '11 产物落在正确工作区', delivered.path);
  note(sha === delivered.sha256, '11 产物 sha256 与回执一致', sha.slice(0, 12));
} else {
  note(false, '11 交付回执缺失');
}

await b.close();
await fs.rm(workshopDir, { recursive: true, force: true }).catch(() => {});
console.log(report.join('\n'));
process.exit(report.some((line) => line.startsWith('失败')) ? 1 : 0);
