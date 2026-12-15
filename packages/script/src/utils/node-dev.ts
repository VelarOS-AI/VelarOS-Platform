import type { CodeRunRequest } from '../types/runner.js'

/** 在子进程里复用 Node 和预装包；只有 edit 通过现有项目桥请求宿主写入。 */
export function nodeDevModule(request: CodeRunRequest, cwd: string): string {
  const canEdit =
    request.mode !== 'observe' && request.operations['velaros:project']?.includes('commit')
  return String.raw`import { createReadStream, realpathSync, statSync } from 'node:fs';
import { opendir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
export const cwd = ${JSON.stringify(cwd)};
const roots = ${JSON.stringify(request.host?.projectRoots ?? [])};

function fail(code, message) {
  throw Object.assign(new Error(message), {code});
}
function inside(root, path) {
  const part = relative(root, path);
  if (isAbsolute(part) || part === '..' || part.startsWith('..' + sep))
    fail('VALIDATION', 'Path outside project: ' + path);
  return path;
}
export function project(name) {
  if (typeof name !== 'string' || !name) fail('VALIDATION', 'Expected project directory');
  const candidates = new Set();
  function add(path, parent) {
    if (!statSync(path, {throwIfNoEntry:false})?.isDirectory()) return;
    const canonical = realpathSync(path);
    if (parent) inside(realpathSync(parent), canonical);
    candidates.add(canonical);
  }
  if (isAbsolute(name)) add(name);
  else for (const root of roots.length ? roots : [cwd]) {
    if (basename(root) === name) add(root);
    add(inside(root, resolve(root, name)), root);
  }
  if (candidates.size === 0) fail('NOT_FOUND', 'Project not found: ' + name);
  if (candidates.size !== 1) fail('CONFLICT', 'Ambiguous project, use absolute path: ' + [...candidates].join(', '));
  return tools([...candidates][0]);
}

function positive(value) {
  if (!Number.isSafeInteger(value) || value < 1) fail('VALIDATION', 'Expected positive integer');
  return value;
}
function capture({limit = 8000} = {}) {
  positive(limit);
  const result = {text:'', truncated:false};
  function append(chunk) {
    const left = limit - result.text.length;
    result.text += chunk.slice(0, left);
    if (chunk.length > left) {
      result.truncated = true;
      if (/[\uD800-\uDBFF]$/u.test(result.text)) result.text = result.text.slice(0,-1);
    }
    return result.truncated;
  }
  return {result, append};
}

function tools(cwd) {
  async function file(path) {
    const target = inside(cwd, resolve(cwd, path));
    return inside(await realpath(cwd), await realpath(target));
  }
  // 按块扫描，保留原始换行；单行超长也不把整个文件装入内存。
  async function lines(path, start, end, options) {
    if (positive(start) > positive(end)) fail('VALIDATION', 'Invalid line range');
    const {result, append} = capture(options);
    let line = 1;
    for await (const chunk of createReadStream(await file(path), {encoding:'utf8'})) {
      let offset = 0;
      while (offset < chunk.length) {
        const lf = chunk.indexOf('\n', offset);
        const next = lf < 0 ? chunk.length : lf + 1;
        if (line >= start && append(chunk.slice(offset, next))) return result;
        if (lf >= 0 && ++line > end) return result;
        offset = next;
      }
    }
    return result;
  }
  async function ls(path = '.', options) {
    const {result, append} = capture(options);
    for await (const entry of await opendir(await file(path))) {
      if (append(entry.name + (entry.isDirectory() ? '/' : '') + '\n')) break;
    }
    return result;
  }
  async function run(command, options = {}) {
    const {execa, execaCommand} = await import('velaros:npm/execa');
    const stdout = capture(options), stderr = capture(options);
    const config = {cwd, stdin:'ignore', timeout:positive(options.timeoutMs ?? 30000), reject:false, buffer:false};
    const child = typeof command === 'string' ? execaCommand(command, config) : execa(command[0], command.slice(1), config);
    // 即使超出预算也持续排空管道，避免截断输出改变命令的执行结果。
    child.stdout?.setEncoding('utf8').on('data', stdout.append);
    child.stderr?.setEncoding('utf8').on('data', stderr.append);
    const result = await child;
    if (result.failed && !stderr.result.text) stderr.append(result.shortMessage);
    return {stdout:stdout.result.text, stderr:stderr.result.text, exitCode:result.exitCode ?? null,
      signal:result.signal ?? null, timedOut:result.timedOut, truncated:stdout.result.truncated || stderr.result.truncated};
  }
  async function search(args, options) {
    const {rgPath} = await import('velaros:npm/@vscode/ripgrep');
    return run([rgPath, '--no-config', '--color=never', ...args, '--', '.'], options);
  }
  async function edit(changes) {
    if (!${Boolean(canEdit)}) fail('PERMISSION', 'Requires execute mode and velaros:project.commit');
    const {commit} = await import('velaros:project');
    return commit({projectRoot:cwd, changes:Array.isArray(changes) ? changes : [changes]});
  }
  return Object.freeze({cwd, lines, ls, run, edit,
    read:(path, options) => lines(path, 1, Number.MAX_SAFE_INTEGER, options),
    rg:(pattern, options) => search(['-n', '--no-heading', '-e', pattern], options),
    files:(glob, options) => search(['--files', ...(glob === undefined ? [] : ['-g', glob])], options),
    diff:options => run(['git','diff','--no-ext-diff','--no-color','--','.'], options),
  });
}
export const {read, lines, ls, rg, files, run, edit, diff} = tools(cwd);
`
}
