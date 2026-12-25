import { writeFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { WorkspaceScriptEntry } from '../types/environment.js'

import { isEmpty, isUndefined, toNullable, toOptional, TypeGuards } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import {
  CodeSurfaceLimits,
  NodeDefaultPackages,
  NodeExecutionLimits,
  NodeRuntimePackagePrefix,
  ScriptOutputLimits,
} from '../contract/constants.js'
import type { NodeRuntimeEnvironment } from '../types/environment.js'
import type { CodeRunRequest } from '../types/runner.js'

import { runtimePackageNames } from './runtime-package-names.js'
import { createOutputCollector, validateOutputOptions } from './output-capture.js'
import { normalizeNodeCapabilityImport } from './program.js'

/** 默认 npm 包拥有整个导入命名空间，子路径仍由 Node 的 exports 规则核对。 */
function isDefaultPackage(specifier: string): boolean {
  return NodeDefaultPackages.some((name) => specifier === name || specifier.startsWith(`${name}/`))
}

/** 正式输出合同的原生模块；普通任务直接使用 console，内部结构化产物按需导入。 */
function outputModule(): string {
  const guards = Object.entries({ ...TypeGuards, isEmpty, toNullable, toOptional })
    .map(([name, guard]) => {
      const body = guard.toString()
      const source =
        /^(?:async\s+)?[\w$]+\s*\(/u.test(body) && !body.startsWith('function ')
          ? `function ${body}`
          : body
      return `const ${name}=(${source});`
    })
    .join('\n')
  return `import {appendFileSync} from 'node:fs';
${guards}
const collector = (${createOutputCollector.toString()})(${JSON.stringify(ScriptOutputLimits)}, (${validateOutputOptions.toString()}), event => {
  appendFileSync(process.env.VELAROS_OUTPUT_FILE, JSON.stringify(event)+'\\n');
});
const emitOutput = collector.output;
const pendingOutputs = new Set();
let outputKeepAlive;
export function output(value, options) {
  if (value && typeof value.then === 'function') {
    const task = (async () => {
      let resolved;
      try { resolved = await value; }
      catch (error) {
        const message = String(error && error.message ? error.message : error);
        try { emitOutput('promise rejected: ' + message, Object.assign({}, options, { type: 'text' })); }
        catch (outputError) { console.error(outputError); }
        return;
      }
      try { emitOutput(resolved, options); }
      catch (outputError) { console.error(outputError); }
    })().finally(() => {
      pendingOutputs.delete(task);
      if (pendingOutputs.size === 0 && outputKeepAlive) { clearInterval(outputKeepAlive); outputKeepAlive = undefined; }
    });
    pendingOutputs.add(task);
    if (!outputKeepAlive) outputKeepAlive = setInterval(() => {}, 1000);
    return task;
  }
  return emitOutput(value, options);
}
output.configure = collector.output.configure;
const sendDecision=async body=>(await import('./bridge.mjs')).send('/decision',body);
import {Worker} from 'node:worker_threads';
let sample, version=0, published=0;
let queue=Promise.resolve();
export const observe = value => {
  if (typeof value === 'function') sample=value;
  else { const snapshot=JSON.stringify(value); if(snapshot===undefined) throw new TypeError('observe requires JSON'); sample=()=>JSON.parse(snapshot); }
  version++;
};
function snapshot(handoff,data){
  const state=sample?.();
  if(sample && (state===undefined || typeof state?.then==='function'))throw new TypeError('observe requires a synchronous JSON snapshot');
  const body=JSON.stringify({handoff,state,data});
  if(body.length>${NodeExecutionLimits.decisionChars})throw new RangeError('Decision snapshot too large');
  return JSON.parse(body);
}
function publish(){
  const body=snapshot(false);
  const current=version;
  const delivery=queue.then(()=>sendDecision(body)).then(()=>{published=current;});
  queue=delivery.catch(()=>{});
  return delivery;
}
observe.publish=async()=>{if(!sample)throw new TypeError('No observation');await publish();};
// 交接不能靠异常或悬空 Promise：调用栈不再让出给用户代码，独立线程只负责送达宿主。
export function handoff(data){
  try {
    const body=snapshot(true,data);
    const gate=new Int32Array(new SharedArrayBuffer(4));
    new Worker(new URL('./handoff.mjs',import.meta.url),{execArgv:[],workerData:{body,gate}});
    Atomics.wait(gate,0,0,10000);
    console.error('Host did not terminate the program for handoff');
  } catch (error) { console.error(error); }
  // 宿主拒绝、数据无效或通信中断：失败退出，不恢复原控制流。
  process.exit(1);
}
export async function finishObservation(){while(pendingOutputs.size>0)await Promise.allSettled([...pendingOutputs]);await queue;if(version!==published)await observe.publish();}
`
}

/** 在实际执行进程内刷新包目录，避免宿主的 package.json 缓存跨执行污染工作区解析。 */
function packageCatalogModule(): string {
  return `import {findPackageJSON} from 'node:module';
import {readFileSync,realpathSync,readdirSync} from 'node:fs';
import {dirname,join,delimiter} from 'node:path';
export function discoverExecution() {
  const pathKey = Object.keys(process.env).find(key => process.platform === 'win32' ? key.toLowerCase() === 'path' : key === 'PATH');
  return {node:process.version,executable:process.execPath,platform:process.platform,arch:process.arch,cwd:process.cwd(),path:(process.env[pathKey] ?? '').split(delimiter)};
}
export function discoverPackages(index, importer) {
  const catalog = JSON.parse(readFileSync(index,'utf8'));
  return catalog.packages.map(installed => {
    let packageJson;
    try { packageJson = findPackageJSON(installed.name,importer); }
    catch (error) {
      if(error.code === 'ERR_MODULE_NOT_FOUND') return installed;
      return {name:installed.name,source:'workspace',runtimeImport:installed.runtimeImport,runtimeVersion:installed.runtimeVersion,runtimePackageJson:installed.runtimePackageJson,runtimeReadme:installed.runtimeReadme,error:{code:error.code ?? 'UNAVAILABLE',message:String(error.message ?? error)}};
    }
    const reference = {name:installed.name,source:'workspace',packageJson,runtimeImport:installed.runtimeImport,runtimeVersion:installed.runtimeVersion,runtimePackageJson:installed.runtimePackageJson,runtimeReadme:installed.runtimeReadme};
    try {
      reference.root = realpathSync(dirname(packageJson));
      reference.packageJson = join(reference.root,'package.json');
      const manifest = JSON.parse(readFileSync(reference.packageJson,'utf8'));
      if(typeof manifest?.version === 'string') reference.version = manifest.version;
      const readme = readdirSync(reference.root,{withFileTypes:true})
        .filter(entry => entry.isFile() && /^readme(?:\\.(?:md|markdown|txt|rst))?$/iu.test(entry.name))
        .map(entry => entry.name).sort()[0];
      if(readme) reference.readme = join(reference.root,readme);
    } catch (error) { reference.error = {code:error.code ?? 'VALIDATION',message:String(error.message ?? error)}; }
    return reference;
  });
}
`
}

/** 授权能力与预装 npm 包共用加载入口，工作区依赖优先交给 Node 正常解析。 */
export async function nodeProgramSource(
  request: CodeRunRequest,
  catalog: string,
  cwd: string,
  capabilities: Readonly<Record<string, string>>,
  packageDirectory?: string,
  runtime?: NodeRuntimeEnvironment,
  scripts?: readonly WorkspaceScriptEntry[]
): Promise<{ bootstrap: string; preload: string; entrypoint: string }> {
  const specifiers: Record<string, string> = Object.create(null)
  const sources: Record<string, string> = Object.create(null)
  const url = (path: string) => pathToFileURL(path).href
  const packageParents: Record<string, string> = Object.create(null)
  for (const name of runtimePackageNames(packageDirectory))
    packageParents[name] = packageDirectory
      ? url(join(packageDirectory, 'package.json'))
      : import.meta.url
  for (const pkg of runtime?.packages ?? []) {
    if (Object.hasOwn(packageParents, pkg.name) && !isDefaultPackage(pkg.name))
      throw new AppError('CONFLICT', `运行环境包名重复：${pkg.name}`)
    packageParents[pkg.name] = url(join(pkg.directory, 'package.json'))
  }
  const isRuntimePackage = (name: string) =>
    Object.keys(packageParents).some((pkg) => name === pkg || name.startsWith(`${pkg}/`))
  for (const [name, file] of Object.entries(capabilities)) {
    if (
      isBuiltin(name) ||
      ['velaros', 'velaros:program'].includes(name) ||
      name.startsWith(NodeRuntimePackagePrefix) ||
      `velaros:${name}`.startsWith(NodeRuntimePackagePrefix) ||
      isRuntimePackage(name) ||
      Object.hasOwn(specifiers, name)
    )
      throw new AppError('CONFLICT', `能力包导入名冲突：${name}`)
    specifiers[name] = url(join(catalog, file))
    if (!name.includes(':')) {
      if (Object.hasOwn(capabilities, `velaros:${name}`))
        throw new AppError('CONFLICT', `能力包导入名冲突：velaros:${name}`)
      specifiers[`velaros:${name}`] = specifiers[name]!
    }
  }
  await writeFile(join(catalog, 'output.mjs'), outputModule(), { mode: 0o600 })
  await writeFile(
    join(catalog, 'handoff.mjs'),
    `import {workerData} from 'node:worker_threads';
import {send} from './bridge.mjs';
const {body,gate}=workerData;
try { await send('/decision',body); }
catch(error) { console.error(error); }
finally { Atomics.store(gate,0,1); Atomics.notify(gate,0); }
`,
    { mode: 0o600 }
  )
  await writeFile(
    join(catalog, 'program.mjs'),
    `
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
export const input = freeze(${isUndefined(request.input) ? 'undefined' : `JSON.parse(${JSON.stringify(JSON.stringify(request.input))})`});
export const blobs = freeze(JSON.parse(${JSON.stringify(JSON.stringify(request.blobs))}));
`,
    { mode: 0o600 }
  )
  specifiers['velaros:program'] = url(join(catalog, 'program.mjs'))
  specifiers.velaros = url(join(catalog, 'standard.mjs'))
  await writeFile(
    join(catalog, 'standard.mjs'),
    "export {output,observe,handoff} from './output.mjs';\n",
    {
      mode: 0o600,
    }
  )
  const packages = new Set<string>()
  for (const [index, pkg] of (request.packages ?? []).entries()) {
    if (
      packages.has(pkg.specifier) ||
      isBuiltin(pkg.specifier) ||
      pkg.specifier.startsWith(NodeRuntimePackagePrefix) ||
      isRuntimePackage(pkg.specifier) ||
      (Object.hasOwn(specifiers, pkg.specifier) && pkg.specifier !== 'velaros')
    )
      throw new AppError('CONFLICT', `能力包导入名冲突：${pkg.specifier}`)
    packages.add(pkg.specifier)
    const file = pkg.specifier === 'velaros' ? 'standard.mjs' : `package-${index}.mjs`
    const members = Object.entries(pkg.exports).filter(([, target]) =>
      Object.hasOwn(capabilities, target)
    )
    await writeFile(
      join(catalog, file),
      [
        ...(pkg.specifier === 'velaros'
          ? ["export {output,observe,handoff} from './output.mjs';"]
          : []),
        ...members.map(
          ([name, target]) => `export * as ${JSON.stringify(name)} from ${JSON.stringify(target)};`
        ),
      ].join('\n'),
      { mode: 0o600 }
    )
    specifiers[pkg.specifier] = url(join(catalog, file))
  }
  const loader = join(catalog, 'loader.mjs')
  await writeFile(
    loader,
    `import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
const specifiers = JSON.parse(${JSON.stringify(JSON.stringify(specifiers))});
const packages = JSON.parse(${JSON.stringify(JSON.stringify(packageParents))});
const normalizeNodeCapabilityImport = (${normalizeNodeCapabilityImport.toString()});
export function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(${JSON.stringify(NodeRuntimePackagePrefix)})) {
    const requested = specifier.slice(${NodeRuntimePackagePrefix.length});
    const name = Object.keys(packages).find(name => requested === name || requested.startsWith(name+'/'));
    if (!name || requested.split('/').some(part => !part || part === '.' || part === '..' || /[%\\\\?#]/u.test(part))) throw Object.assign(new Error('当前会话未授权宿主 npm 包 '+specifier), {code:'PERMISSION'});
    if (context.conditions.includes('require')) return nextResolve(createRequire(packages[name]).resolve(requested),context);
    return nextResolve(requested, {...context, parentURL:packages[name]});
  }
  if (Object.hasOwn(specifiers, specifier)) return {url:specifiers[specifier], shortCircuit:true};
  const canonical = normalizeNodeCapabilityImport(specifier);
  if (Object.hasOwn(specifiers, canonical)) return {url:specifiers[canonical], shortCircuit:true};
  if ((specifier.startsWith('velaros:') || specifier.startsWith('skill:'))) throw Object.assign(new Error('当前会话未授权包 '+specifier), {code:'PERMISSION'});
  try { return nextResolve(specifier, context); }
  catch (error) {
    const name = Object.keys(packages).find(name => specifier === name || specifier.startsWith(name+'/'));
    if (!name || !['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND'].includes(error.code) || error.url) throw error;
    const parent = context.parentURL ?? ${JSON.stringify(url(join(cwd, 'package.json')))};
    if (parent.startsWith('file:') && createRequire(parent).resolve.paths(name)?.some(root => existsSync(join(root,name)))) throw error;
    if (context.conditions.includes('require')) return nextResolve(createRequire(packages[name]).resolve(specifier),context);
    return nextResolve(specifier, {...context, parentURL:packages[name]});
  }
}
`,
    { mode: 0o600 }
  )
  const preload = url(join(catalog, 'preload.mjs'))
  await writeFile(
    join(catalog, 'preload.mjs'),
    `import {registerHooks} from 'node:module'; import {resolve} from ${JSON.stringify(url(loader))}; registerHooks({resolve});\n`,
    { mode: 0o600 }
  )
  // 子进程只继承能力解析；本轮虚拟源码不遮蔽磁盘上同路径的普通脚本。
  const entry = url(resolve(cwd, request.path ?? '__velaros_program__.mjs'))
  sources[entry] = request.source
  for (const [path, source] of Object.entries(request.modules)) {
    const target = url(resolve(cwd, path))
    if (Object.hasOwn(sources, target)) throw new AppError('CONFLICT', `程序模块路径冲突：${path}`)
    sources[target] = source
  }
  const programLoader = join(catalog, 'program-loader.mjs')
  await writeFile(
    programLoader,
    `import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
const sources = JSON.parse(${JSON.stringify(JSON.stringify(sources))});
const scriptImports = new Map(${JSON.stringify((scripts ?? []).map((script) => [new URL(script.module, entry).href, url(script.documentationPath)]))});
let nativeCommonJs = false;
export function useNativeCommonJs() { nativeCommonJs = true; }
export function resolve(specifier, context, nextResolve) {
  const target = specifier.startsWith('file:') ? specifier
    : isAbsolute(specifier) ? pathToFileURL(specifier).href
    : specifier.startsWith('.') && context.parentURL ? new URL(specifier, context.parentURL).href
    : undefined;
  if (target) {
    if (Object.hasOwn(sources, target)) return {url:target, shortCircuit:true};
    const script = scriptImports.get(target);
    if (script) return nextResolve(script, context);
  }
  return nextResolve(specifier, context);
}
export function load(url, context, nextLoad) {
  if (Object.hasOwn(sources, url)) return {format:'module', source:sources[url], shortCircuit:true};
  const result = nextLoad(url, context);
  if (nativeCommonJs && url.startsWith('file:') && result.format === 'commonjs')
    return {...result, format:'commonjs-sync'};
  return result;
}
`,
    { mode: 0o600 }
  )
  const wrapper = join(catalog, 'entry.mjs')
  const packageCatalog = join(catalog, 'packages.mjs')
  const commonJsProbe = join(catalog, 'commonjs-probe.cjs')
  await writeFile(packageCatalog, packageCatalogModule(), { mode: 0o600 })
  await writeFile(commonJsProbe, "module.exports = typeof require.resolve.paths === 'function';", {
    mode: 0o600,
  })
  await writeFile(wrapper, `import * as exports from ${JSON.stringify(entry)}; export {exports};`, {
    mode: 0o600,
  })
  const bootstrap = `import {registerHooks} from 'node:module';
import {discoverPackages,discoverExecution} from ${JSON.stringify(url(packageCatalog))};
import ${JSON.stringify(preload)};
import {send,releaseCalls} from ${JSON.stringify(url(join(catalog, 'bridge.mjs')))};
import {resolve,load,useNativeCommonJs} from ${JSON.stringify(url(programLoader))};
registerHooks({resolve,load});
try {
  // Some Node 24 builds route CommonJS through the reduced ESM require when a load hook is present.
  if (!(await import(${JSON.stringify(url(commonJsProbe))})).default) useNativeCommonJs();
  await send('/packages',{packages:discoverPackages(${JSON.stringify(join(catalog, 'index.json'))},${JSON.stringify(entry)}),execution:discoverExecution()});
  const {exports} = await import(${JSON.stringify(url(wrapper))});
  const {finishObservation}=await import(${JSON.stringify(url(join(catalog, 'output.mjs')))});
  await finishObservation();
  const names = Object.keys(exports);
  const value = names.length === 1 && names[0] === 'default' ? exports.default : names.length ? exports : undefined;
  await send('/result', {value});
} catch (error) {
  console.error(error.stack ?? error);
  const location = String(error.stack).split('\\n').find(line => line.includes(${JSON.stringify(`${entry}:`)}));
  const line = location?.slice(location.indexOf(${JSON.stringify(`${entry}:`)}) + ${JSON.stringify(`${entry}:`)}.length).match(/^([0-9]+):/);
  const message = String(error.message ?? error);
  const detail = message.length > ${CodeSurfaceLimits.failureChars} ? message.slice(0, ${CodeSurfaceLimits.failureChars})+'（字符省略，完整错误见输出日志）' : message;
  await send('/result', {error:{code:error.code ?? 'PROGRAM_ERROR', message:detail, ...(line ? {line:Number(line[1])} : {})}});
  process.exitCode = 1;
} finally { releaseCalls(); }
`
  const entrypoint = join(catalog, 'bootstrap.mjs')
  await writeFile(entrypoint, bootstrap, { mode: 0o600 })
  return { bootstrap, preload, entrypoint }
}
