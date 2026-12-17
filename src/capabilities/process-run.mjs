// 能力 process-run：在 Toolkit 工作区内执行结构化进程命令（受限档位下项目命令执行的入口）。
// 不是 Windows 沙箱：cwd 强制限定在工作区，秘密目录与危险 cmd 元字符在入口拒绝；进程仍以当前运行身份执行。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { assertNotSecretPath, isInside, realResolve, mentionsSecretPath } from '../core/paths.mjs';

const SAFE_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USER',
  'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC',
  'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'PYTHONIOENCODING', 'PYTHONUTF8', 'PYTHONUNBUFFERED',
];

const MAX_CAPTURE = 1024 * 1024;

function pathCandidates(command) {
  const raw = String(command ?? '');
  if (raw === '') return [];
  if (/[\\/]/.test(raw)) return [path.resolve(raw)];
  const dirs = String(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = String(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const lower = raw.toLowerCase();
  const hasExt = exts.some((ext) => lower.endsWith(ext.toLowerCase()));
  const out = [];
  for (const dir of dirs) {
    if (hasExt) out.push(path.join(dir, raw));
    else for (const ext of exts) out.push(path.join(dir, `${raw}${ext}`));
  }
  return out;
}

function resolveExecutable(command) {
  for (const candidate of pathCandidates(command)) {
    try {
      if (fs.statSync(candidate).isFile()) return fs.realpathSync.native(candidate);
    } catch { /* next */ }
  }
  return null;
}

function quoteCmdArg(value) {
  const text = String(value ?? '');
  if (/[\r\n"&|<>^%!]/.test(text)) {
    const err = new Error('PROCESS_CMD_UNSAFE_ARG: cmd/bat 参数含受保护字符（引号、换行、&|<>^%!），请改用 .exe 或 Node 脚本直调');
    err.retryable = false;
    throw err;
  }
  return /[\s()]/.test(text) ? `"${text}"` : text;
}

function processAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 结束整棵进程树，并等它真的退出（Windows：taskkill /T /F 同步等完 + 复核 alive）。
 * 必须趁父进程还活着调用：父进程先退掉，taskkill 就找不到它的子孙进程了。
 */
async function killTree(pid, { graceMs = 3000, taskkillTimeoutMs = 5000 } = {}) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return { attempted: false, ok: true, status: null, error: null };
  let status = null;
  let error = null;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/pid', String(target), '/T', '/F'], {
      windowsHide: true, timeout: taskkillTimeoutMs, encoding: 'utf8',
    });
    status = result?.status ?? null;
    error = result?.error ? String(result.error.message ?? result.error) : null;
  } else {
    try { process.kill(target, 'SIGKILL'); } catch (err) { error = String(err?.message ?? err); }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && processAlive(target)) await sleep(100);
  const exited = !processAlive(target);
  return { attempted: true, ok: exited, status, error };
}

export async function run(input, ctx) {
  ctx?.signal?.throwIfAborted?.();
  const workshopDir = ctx?.workshopDir;
  if (typeof workshopDir !== 'string' || workshopDir === '') {
    const err = new Error('PROCESS_NO_WORKSPACE:process-run 需要 Toolkit 工作区根（受限档位的项目命令只能在任务工作区内执行）');
    err.retryable = false;
    throw err;
  }
  const realWorkshop = fs.realpathSync.native(workshopDir);
  const command = String(input?.command ?? '').trim();
  if (!command) {
    const err = new Error('PROCESS_NO_COMMAND:要给 command');
    err.retryable = false;
    throw err;
  }
  if (input?.args !== undefined && !Array.isArray(input.args)) {
    const err = new Error('PROCESS_ARGS_ARRAY_REQUIRED:args 必须是字符串数组，不要传整条命令行');
    err.retryable = false;
    throw err;
  }
  const argv = (Array.isArray(input?.args) ? input.args : []).map((item) => String(item));
  for (const arg of [command, ...argv]) {
    const hit = mentionsSecretPath(arg);
    if (hit) {
      const err = new Error(`SECRET_PATH_DENIED:命令参数引用了秘密区域 ${hit}`);
      err.retryable = false;
      throw err;
    }
  }
  const cwd = realResolve(typeof input?.cwd === 'string' && input.cwd.trim() !== '' ? input.cwd : '.', realWorkshop);
  assertNotSecretPath(cwd);
  if (!isInside(cwd, realWorkshop)) {
    const err = new Error(`PATH_OUTSIDE_WORKSHOP:${input?.cwd ?? '.'}（process-run 只能在当前 Toolkit 工作区内执行）`);
    err.retryable = false;
    throw err;
  }
  let cwdStat;
  try { cwdStat = fs.statSync(cwd); } catch { cwdStat = null; }
  if (!cwdStat?.isDirectory()) {
    const err = new Error(`PROCESS_CWD_MISSING:${input?.cwd ?? '.'}`);
    err.retryable = false;
    throw err;
  }
  const exe = resolveExecutable(command);
  if (!exe) {
    const err = new Error(`PROCESS_COMMAND_NOT_FOUND:${command}`);
    err.retryable = false;
    throw err;
  }
  const ext = path.extname(exe).toLowerCase();
  let spawnCmd = exe;
  let spawnArgs = argv;
  if (ext === '.cmd' || ext === '.bat') {
    const line = [`"${exe}"`, ...argv.map(quoteCmdArg)].join(' ');
    spawnCmd = process.env.ComSpec || 'cmd.exe';
    spawnArgs = ['/d', '/s', '/c', `"${line}"`];
  } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    spawnCmd = process.execPath;
    spawnArgs = [exe, ...argv];
  }
  const timeoutMs = Number.isFinite(Number(input?.timeoutMs)) && Number(input.timeoutMs) > 0
    ? Math.min(Number(input.timeoutMs), 24 * 3600 * 1000)
    : 120_000;
  const env = {};
  for (const key of SAFE_ENV_KEYS) if (typeof process.env[key] === 'string') env[key] = process.env[key];
  const extraEnv = input?.env && typeof input.env === 'object' ? input.env : {};
  for (const [key, value] of Object.entries(extraEnv)) {
    if (typeof value === 'string') env[key] = value;
  }
  return await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(spawnCmd, spawnArgs, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(new Error(`PROCESS_SPAWN_FAILED:${error?.message ?? error}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    const append = (which, chunk) => {
      const text = String(chunk);
      if (which === 'out') {
        if (stdout.length + text.length > MAX_CAPTURE) { truncated = true; return; }
        stdout += text;
      } else {
        if (stderr.length + text.length > MAX_CAPTURE) { truncated = true; return; }
        stderr += text;
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => append('out', chunk));
    child.stderr?.on('data', (chunk) => append('err', chunk));
    // 超时/取消：先结束整棵进程树（父进程还活着才找得到子孙），等 taskkill 跑完并复核退出，再返回结果。
    let treeKill = null;
    const terminate = () => {
      if (!treeKill) treeKill = killTree(child.pid).catch((err) => ({ attempted: true, ok: false, status: null, error: String(err?.message ?? err) }));
      return treeKill;
    };
    const timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
    const onAbort = () => { aborted = true; terminate(); };
    if (ctx?.signal) {
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.once('error', (error) => {
      clearTimeout(timer);
      ctx?.signal?.removeEventListener?.('abort', onAbort);
      reject(new Error(`PROCESS_SPAWN_FAILED:${error?.message ?? error}`));
    });
    child.once('close', async (code, signal) => {
      clearTimeout(timer);
      ctx?.signal?.removeEventListener?.('abort', onAbort);
      const tree = treeKill ? await treeKill : null;
      const status = timedOut ? 'timeout' : (aborted ? 'cancelled' : (code === 0 ? 'completed' : 'error'));
      resolve({
        ok: code === 0 && !timedOut && !aborted,
        status,
        exitCode: code,
        signal: signal ?? null,
        timedOut,
        aborted,
        truncated,
        treeKilled: tree ? tree.ok === true : null,
        stdout,
        stderr,
        cwd,
        command: exe,
      });
    });
  });
}

export const contract = {
  id: 'process.run',
  summary: '在 Toolkit 工作区内执行结构化进程命令（参数数组、超时、取消、进程树终止）',
  boundary: 'organize',
  effect: 'fs',
  reversible: false,
  writes: true,
  writeScope: 'workspace',
  approval: 'none',
  idempotency: 'unknown',
  exposure: 'direct',
  inputSchema: {
    type: 'object',
    required: ['command'],
    additionalProperties: false,
    properties: {
      command: { type: 'string', description: '可执行文件路径或 PATH 中的命令名' },
      args: { type: 'array', items: { type: 'string' }, description: '参数数组（不是整条命令行字符串）' },
      cwd: { type: 'string', description: '工作区内的相对路径或绝对路径，默认工作区根' },
      timeoutMs: { type: 'number', minimum: 1, description: '超时毫秒，默认 120000' },
      env: { type: 'object', additionalProperties: { type: 'string' }, description: '额外环境变量' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['ok', 'status', 'exitCode', 'signal', 'timedOut', 'aborted', 'truncated', 'treeKilled', 'stdout', 'stderr', 'cwd', 'command'],
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      status: { type: 'string', enum: ['completed', 'timeout', 'cancelled', 'error'] },
      exitCode: { type: ['number', 'null'] },
      signal: { type: ['string', 'null'] },
      timedOut: { type: 'boolean' },
      aborted: { type: 'boolean' },
      truncated: { type: 'boolean' },
      treeKilled: { type: ['boolean', 'null'] },
      stdout: { type: 'string' },
      stderr: { type: 'string' },
      cwd: { type: 'string' },
      command: { type: 'string' },
    },
  },
  run,
};
