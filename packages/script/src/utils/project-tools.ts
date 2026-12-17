/**
 * 会话工作区里的 project-tools.js 模板：项目里的读、搜、跑命令、看差异和改文件。
 * 首次执行时写进会话工作区，之后归会话所有——模型可以读、可以改，平台升级不覆盖已有文件。
 * 源码同时放进 Node 环境说明，模型看到的就是它运行的那份。宿主数据（项目绑定）运行时从 VELAROS_HOST_DIR/index.json 读，不写死进源码。
 */
export const ProjectToolsFileName = 'project-tools.js'

/** project-tools.js 的完整源码。 */
export const ProjectToolsSource = String.raw`import { createReadStream, readFileSync, realpathSync, statSync, constants } from 'node:fs';
import { opendir, realpath, access, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
export const cwd = process.cwd();
// 宿主目录：绑定的项目目录与执行模式；读不到就只用执行目录。
const host = (() => {
  try { return JSON.parse(readFileSync(join(process.env.VELAROS_HOST_DIR, 'index.json'), 'utf8')); }
  catch { return {}; }
})();
const roots = host.projectRoots ?? [];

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

// 按块消费完整管道，只保留有界的行；超长记录在换行前不再累积。
function lineReader(size, accept) {
  let pending = '', clipped = false;
  function flush() {
    accept(pending, clipped);
    pending = '';
    clipped = false;
  }
  function append(chunk) {
    let from = 0;
    while (from < chunk.length) {
      const lf = chunk.indexOf('\n', from);
      const end = lf < 0 ? chunk.length : lf;
      const take = Math.min(size - pending.length, end - from);
      pending += chunk.slice(from, from + take);
      if (take < end - from) clipped = true;
      if (lf < 0) break;
      flush();
      from = lf + 1;
    }
  }
  return {append, finish() { if (pending || clipped) flush(); }};
}

// 不替换原文前缀，也不根据日志推断退出状态；摘要只选原输出中的关键行。
function commandStream(options) {
  const head = capture(options);
  const info = {chars:0, diagnostics:[], summary:[]};
  let tail = '', context = 0;
  const size = Math.min(1024, options.limit ?? 8000);
  const reader = lineReader(1024, raw => {
    const line = raw.replace(/\x1b\[[0-9;]*m/g,'').trim();
    if (!line) return;
    const excerpt = line.slice(0,Math.min(320,size)).toWellFormed();
    if (/^(?:ℹ\s*)?(?:tests|pass|fail|skipped|cancelled|suites|duration_ms|test suites)\b|^(?:测试|通过|失败)[:：\s]|^\d+\s+(?:pass|fail|passed|failed|skipped)\b/i.test(line)) {
      info.summary.push(excerpt);
      if (info.summary.length > 8) info.summary.shift();
    } else if (info.diagnostics.length < 6) {
      if (/\berror\s+TS\d+|^(?:✖|✗|×|FAIL\b|\(fail\)|not ok\b|fatal:|[\w.]*Error\b|E[A-Z]{3,}:)|\b(?:error|failed):|^Traceback \(|^Author identity unknown/i.test(line)) context=3;
      if (context > 0) {info.diagnostics.push(excerpt); context--;}
    }
  });
  function append(chunk) {
    info.chars += chunk.length;
    if (!head.result.truncated) head.append(chunk);
    tail = (tail + chunk).slice(-size);
    reader.append(chunk);
  }
  function finish() {
    reader.finish();
    if (head.result.truncated) info.tail = tail.toWellFormed();
    return info;
  }
  return {append,finish,result:head.result};
}

function tools(cwd) {
  async function file(path) {
    const target = inside(cwd, resolve(cwd, path));
    const root = await realpath(cwd);
    try { return inside(root, await realpath(target)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // 缺失的路径可能经过符号链接。只列出已通过真实根校验的父目录。
      const names = [];
      try {
        const parent = inside(root, await realpath(dirname(target)));
        const stem = basename(target).split('.')[0].slice(0,3).toLowerCase();
        let scanned = 0;
        for await (const entry of await opendir(parent)) {
          if (entry.name.toLowerCase().startsWith(stem)) names.push(entry.name.slice(0,100));
          if (++scanned >= 128 || names.length >= 5) break;
        }
      } catch { /* 没有可读父目录也保留原始错误。 */ }
      error.message += names.length ? '；同目录候选：' + JSON.stringify(names) : '；请用 p.ls() 或 p.files(glob) 核对相对路径。';
      throw error;
    }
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
  async function readMany(paths, options = {}) {
    if (!Array.isArray(paths) || paths.length > 32 || !paths.every(path => typeof path === 'string' && path.length > 0))
      fail('VALIDATION','readMany 需要至多 32 个非空路径');
    const limit = positive(options.limit ?? 8000);
    let remaining = 256000;
    const result = [];
    for (const path of paths) {
      if (!remaining) {result.push({path,text:'',truncated:true});continue;}
      try {
        const value = await lines(path,1,Number.MAX_SAFE_INTEGER,{limit:Math.min(remaining,limit)});
        remaining -= value.text.length;
        result.push({path,...value});
      } catch (error) {
        result.push({path,text:'',truncated:false,error:{code:error.code ?? 'UNAVAILABLE',message:error.message.slice(0,680)}});
      }
    }
    return result;
  }
  async function environment(names = ['node','bun','npm','pnpm','git','python3','rg']) {
    if (!Array.isArray(names) || names.length > 24 || !names.every(name => typeof name === 'string' && /^[a-z0-9_][a-z0-9._+-]{0,79}$/i.test(name)))
      fail('VALIDATION','environment 需要至多 24 个简单命令名，不能传路径。');
    const windows = process.platform === 'win32';
    const folders = [...new Set((process.env.PATH ?? '').split(delimiter).filter(isAbsolute))];
    const localBins = ['node_modules/.bin','.velaros-workspace/tools/bin'];
    async function locate(name, dirs, local) {
      const suffixes = windows ? ['', '.exe','.cmd','.bat','.com'] : [''];
      for (const dir of dirs) for (const suffix of suffixes) {
        const candidate = resolve(cwd,dir,name+suffix);
        try {
          if (!(await stat(candidate)).isFile()) continue;
          await access(candidate,constants.X_OK);
          if (local) inside(await realpath(cwd),await realpath(candidate));
          return candidate;
        } catch { /* 不可用的目录、断链和越界候选不参与发现。 */ }
      }
      return null;
    }
    let packageManager = null, scripts = [];
    try {
      const manifestPath = await file('package.json');
      if (!(await stat(manifestPath)).isFile()) fail('VALIDATION','项目清单不是文件');
      const manifest = await lines('package.json',1,Number.MAX_SAFE_INTEGER,{limit:131072});
      if (!manifest.truncated) {
        const data = JSON.parse(manifest.text);
        if (typeof data.packageManager === 'string') packageManager=data.packageManager.slice(0,100);
        if (data.scripts && typeof data.scripts === 'object') scripts=Object.keys(data.scripts).slice(0,64).map(key=>key.slice(0,100));
      }
    } catch { /* 包清单不是工具发现的前提。 */ }
    const tools = await Promise.all([...new Set(names)].map(async name => {
      let builtin = name === 'node' ? process.execPath : null;
      if (name === 'rg') {
        try { builtin = (await import('velaros:npm/@vscode/ripgrep')).rgPath; }
        catch { /* 未装配搜索包。 */ }
      }
      const path = await locate(name,folders,false);
      const projectCandidates = (await Promise.all(localBins.map(dir=>locate(name,[dir],true)))).filter(Boolean);
      return {name,path,builtin,projectCandidates};
    }));
    return {node:process.version,packageManager,scripts,tools};
  }
  async function run(command, options = {}) {
    return execute(command, options);
  }
  async function execute(command, options, records) {
    const {execa, execaCommand} = await import('velaros:npm/execa');
    const stdout = records ? undefined : commandStream(options), stderr = commandStream(options);
    const config = {cwd, stdin:'ignore', timeout:positive(options.timeoutMs ?? 30000), reject:false, buffer:false};
    const child = typeof command === 'string' ? execaCommand(command, config) : execa(command[0], command.slice(1), config);
    child.stdout?.setEncoding('utf8').on('data', (records ?? stdout).append);
    child.stderr?.setEncoding('utf8').on('data', stderr.append);
    const result = await child;
    records?.finish();
    const out = stdout?.finish();
    const err = stderr.finish();
    const noMatch = records && result.exitCode === 1;
    const truncated = Boolean(stdout?.result.truncated || stderr.result.truncated);
    let hint;
    if (result.timedOut) hint='命令已超时；先核对进程和已发生的效果，不要直接重试写操作。';
    else if (result.code === 'ENOENT') hint='找不到命令或工作目录。用 p.environment() 核对工具；搜索优先用 p.rg()。项目内候选须确认来源后显式选择。';
    else if (result.failed && /Author identity unknown|unable to auto-detect email/i.test(err.diagnostics.join(' '))) hint='请确认此仓库的 Git 提交身份；不要猜测姓名或邮箱。';
    const fallback = result.failed && !noMatch && !err.chars ? String(result.shortMessage ?? '') : '';
    const errorText = fallback.slice(0,options.limit ?? 8000).toWellFormed();
    const feedback = stdout && (result.failed || truncated) ? {hint,stdout:out,stderr:err} : undefined;
    return {...(feedback ? {feedback} : {}), stdout:stdout?.result.text ?? '', stderr:stderr.result.text || errorText,
      exitCode:result.exitCode ?? null, signal:result.signal ?? null, timedOut:result.timedOut, truncated:truncated || fallback.length > errorText.length};
  }
  async function ripgrep(args, options = {}, records) {
    const {rgPath} = await import('velaros:npm/@vscode/ripgrep');
    return execute([rgPath, '--no-config', '--color=never', ...args, '--', '.'], options, records);
  }
  async function search(pattern, options={}) {
    const {include=[],context=0,maxFiles=20,literal=false,limit=8000} = options;
    if (typeof pattern !== 'string' || !Array.isArray(include) || include.length > 32 || !include.every(g=>typeof g === 'string') ||
        !Number.isSafeInteger(context) || context < 0 || context > 50 || positive(maxFiles)>100 || typeof literal !== 'boolean')
      fail('VALIDATION','search 需要字符串、至多 32 个 glob、context 0..50 和 maxFiles 1..100。');
    let left=positive(limit), truncated=false, count=0;
    const groups=new Map();
    const reader=lineReader(262144,(line,clipped)=>{
      if (clipped) {truncated=true;return;}
      let row;
      try {row=JSON.parse(line);} catch {truncated=true;return;}
      if (row.type!=='match' && row.type!=='context') return;
      if (!left || count>=2000) {truncated=true;return;}
      const {path,lines,line_number}=row.data;
      if (typeof path?.text!=='string' || typeof lines?.text!=='string' || !Number.isInteger(line_number)) {truncated=true;return;}
      const key=path.text.replace(/^\.[\\/]/,'');
      if (!groups.has(key)) {
        if (groups.size>=maxFiles) {truncated=true;return;}
        groups.set(key,{path:key,lines:[]});
      }
      const text=lines.text.replace(/\r?\n$/,'');
      const part=text.slice(0,left).replace(/[\uD800-\uDBFF]$/u,'');
      if (part.length<text.length) {truncated=true;left=part.length;}
      groups.get(key).lines.push({line:line_number,text:part.toWellFormed(),match:row.type==='match'});
      count++;
      left-=part.length;
    });
    const args=['--json','--sort','path','-C',String(context),...include.flatMap(glob=>['-g',glob]),...(literal?['-F']:[]),'-e',pattern];
    const {stdout,...status}=await ripgrep(args,options,reader);
    return {...status,files:[...groups.values()],truncated:truncated||status.truncated};
  }
  async function edit(changes) {
    const {commit} = host.mode === 'observe' ? {} : await import('velaros:project').catch(() => ({}));
    if (typeof commit !== 'function') fail('PERMISSION', 'Requires execute mode and velaros:project.commit');
    return commit({projectRoot:cwd, changes:Array.isArray(changes) ? changes : [changes]});
  }
  const git = Object.freeze({
    status:options => run(['git','--no-optional-locks','status','--short','--branch','--','.'], options),
    diff:(options={}) => run(['git','diff','--no-ext-diff','--no-textconv','--no-color',...(options.staged ? ['--cached'] : []),'--','.'], options),
  });
  return Object.freeze({cwd, lines, ls, run, edit, readMany, environment, git, search,
    searchAndRead:({pattern, context=3, ...options}) => search(pattern, {...options,context}),
    read:(path, options) => lines(path, 1, Number.MAX_SAFE_INTEGER, options),
    rg:(pattern, options) => ripgrep(['-n', '--no-heading', '-e', pattern], options),
    files:(glob, options) => ripgrep(['--files', ...(glob === undefined ? [] : ['-g', glob])], options),
    diff:options => run(['git','diff','--no-ext-diff','--no-color','--','.'], options),
  });
}
export const {read, lines, ls, rg, files, run, edit, diff, readMany, environment, git, search, searchAndRead} = tools(cwd);
`
