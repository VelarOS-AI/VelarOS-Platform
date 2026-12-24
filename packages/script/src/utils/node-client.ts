import ts from 'typescript'

import { isEmpty } from '@velaros-ai/core'

import { NodeEnvironmentVariables, NodeExecutionLimits } from '../contract/constants.js'

import { createModuleExportSlicer } from './compiler.js'

/** 每次执行共享一个标准 ESM 传输模块，短期凭据只从当前子进程环境读取。 */
export function nodeCapabilityBridge(): string {
  return `import {request} from 'node:http';
const sockets = new Set();
export const releaseCalls = () => { for (const socket of sockets) socket.unref(); };
export const send = (path, input) => new Promise((resolve, reject) => {
  const req = request({socketPath:process.env[${JSON.stringify(NodeEnvironmentVariables.socket.name)}], path, method:'POST', headers:{authorization:'Bearer '+process.env[${JSON.stringify(NodeEnvironmentVariables.token.name)}], 'content-type':'application/json'}}, res => {
    let body = '', size = 0;
    res.setEncoding('utf8');
    res.on('data', chunk => { size += Buffer.byteLength(chunk); if (size > ${NodeExecutionLimits.responseBytes}) res.destroy(); else body += chunk; });
    res.on('error', reject);
    res.on('end', () => { try {
      const result = JSON.parse(body);
      if (result.error) reject(Object.assign(new globalThis.Error(result.error.message), {code:result.error.code}));
      else if (res.statusCode !== 200) reject(new globalThis.Error('Host call failed: '+res.statusCode));
      else resolve(result.value);
    } catch (error) { reject(error); } });
  });
  if (path === '/') req.on('socket', socket => { if (!sockets.has(socket)) { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); } });
  req.on('error', reject);
  req.end(JSON.stringify(input));
});
export const invoke = async (namespace, operation, input) => {
  try {return await send('/', {namespace, operation, input});}
  catch(error) {throw Object.assign(new globalThis.Error(error.message, {cause:error}), {code:error.code});}
};
`
}

/** 能力客户端只有普通导出，模型读取文件时不必重复接收传输实现。 */
export function nodeCapabilityClient(namespace: string, operations: readonly string[]): string {
  // Node 的 Buffer 在 JSON 里默认展开为逐字节整数。事务只需原始摘要，新字节用 base64 一次传输。
  const projectCommit = namespace === 'velaros:project' && operations.includes('commit')
  const prepare = projectCommit
    ? `import {createHash, randomUUID} from 'node:crypto';
const encodeChange = change => {
  if (change === null || typeof change !== 'object' || Array.isArray(change)) return change;
  const result = {...change};
  if (change.before instanceof Uint8Array) result.before = {sha256:createHash('sha256').update(change.before).digest('hex')};
  if (change.after instanceof Uint8Array) result.after = {base64:Buffer.from(change.after).toString('base64')};
  return result;
};
const commitFiles = async input => {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return await invoke('velaros:project', 'commit', input);
  }
  const changes = input.changes;
  const request = {...input, requestId:input.requestId ?? randomUUID(),
    changes:Array.isArray(changes) ? changes.map(encodeChange) : encodeChange(changes)};
  try { return await invoke('velaros:project', 'commit', request); }
  catch (error) {
    if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
    return invoke('velaros:project', 'commit', request);
  }
};\n`
    : ''
  return `import {invoke} from './bridge.mjs';\n${prepare}${operations
    .map((operation, index) => {
      const call =
        projectCommit && operation === 'commit'
          ? 'commitFiles'
          : `input => invoke(${JSON.stringify(namespace)}, ${JSON.stringify(operation)}, input)`
      return `const op${index} = ${call};\nexport {op${index} as ${JSON.stringify(operation)}};`
    })
    .join('\n')}\n`
}

/** 同源声明转为普通文件模块；保留注释、导出与全部依赖类型，不维护第二份操作合同。 */
function nodeCapabilityDeclarations(declarations: string, namespace: string): string {
  const file = ts.createSourceFile(
    'host.d.ts',
    declarations,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  return file.statements
    .map((statement) => {
      if (
        ts.isModuleDeclaration(statement) &&
        ts.isStringLiteral(statement.name) &&
        statement.name.text === namespace &&
        statement.body &&
        ts.isModuleBlock(statement.body)
      )
        return (
          declarations.slice(statement.getFullStart(), statement.getStart(file)) +
          statement.body.statements.map((member) => member.getFullText(file)).join('\n')
        )
      return statement.getFullText(file)
    })
    .join('\n')
}

/** 一次投影模块声明和逐方法声明，示例使用工作树列出的公共入口。 */
export function nodeCapabilityDocumentation(
  declarations: string,
  namespace: string,
  operations: readonly string[],
  publicEntry?: { module: string; member: string }
) {
  const flattened = nodeCapabilityDeclarations(declarations, namespace)
  const file = ts.createSourceFile(
    'operations.d.ts',
    flattened,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const methods = new Map<string, ts.FunctionDeclaration>()
  for (const statement of file.statements)
    if (ts.isFunctionDeclaration(statement) && statement.name && !methods.has(statement.name.text))
      methods.set(statement.name.text, statement)
  const docs: Record<string, string> = Object.create(null)
  const slice = createModuleExportSlicer(declarations, namespace)
  const importLine = publicEntry
    ? `import {${publicEntry.member} as capability} from ${JSON.stringify(publicEntry.module)};`
    : `import * as capability from ${JSON.stringify(namespace)};`
  for (const name of operations) {
    const method = methods.get(name)
    if (!method) continue
    const selected = slice([name]).declarations
    if (!selected) continue
    const required = method.parameters.filter(
      (parameter) => !parameter.questionToken && !parameter.initializer
    )
    const args = required.map((parameter) => parameter.name.getText(file)).join(', ')
    const example = `/** 调用示例${!isEmpty(required) ? '（参数按上述声明填写）' : ''}：\n * ${importLine}\n * console.log(await capability[${JSON.stringify(name)}](${args}));\n */`
    docs[name] = `${nodeCapabilityDeclarations(selected, namespace)}\n\n${example}\n`
  }
  return { declarations: flattened, operationDocs: docs }
}
