// 用途：按真实语法节点检查宿主依赖，避免示例、注释和字符串误报。
import { posix } from 'node:path'
import ts from 'typescript'

const forbiddenLayers = {
  main: ['renderer'],
  preload: ['main', 'renderer'],
  renderer: ['main'],
  shared: ['main', 'renderer', 'preload'],
}

function targetLayer(file, specifier) {
  // Electron 资源导入只打包图片，不会把另一个进程的代码带入依赖图。
  if (/\.(?:png|ico|svg|icns)\?asset$/iu.test(specifier)) return undefined
  const path = specifier.startsWith('.')
    ? posix.join(posix.dirname(file), specifier)
    : posix.normalize(
        specifier.replace(/^@(?:([a-z]+))?\//u, (_, alias) => 'src/' + (alias || 'renderer') + '/')
      )
  return /^src\/([^/]+)/u.exec(path)?.[1]
}

function dependency(node) {
  if (ts.isImportDeclaration(node))
    return [node.moduleSpecifier, node.importClause?.namedBindings?.elements]
  if (ts.isExportDeclaration(node)) return [node.moduleSpecifier, node.exportClause?.elements]
  if (ts.isExternalModuleReference(node)) return [node.expression]
  if (ts.isImportTypeNode(node)) return [node.argument.literal]
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
  )
    return [node.arguments[0]]
  return []
}

export function boundaryViolations(file, source, policy = {}) {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const layer = file.split('/')[1]
  const errors = []
  function report(node, message) {
    errors.push(
      `${file}:${syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1} ${message}`
    )
  }
  if (
    policy.forbidForwarding &&
    syntax.statements.length &&
    syntax.statements.every((node) => ts.isExportDeclaration(node) && node.moduleSpecifier)
  )
    report(syntax.statements[0], '纯转发文件应移除，消费方直接导入实现或包的公开入口。')
  function visit(node) {
    if (layer === 'main' && policy.main) {
      if (
        policy.main.noKernelFacade &&
        ts.isNewExpression(node) &&
        node.expression.getText(syntax).split('.').at(-1) === 'KernelModuleHost'
      )
        report(node, 'constructs KernelModuleHost; complete hosts must compose the public Kernel.')
      if (
        policy.main.noKernelFacade &&
        ts.isClassLike(node) &&
        node.name?.text.endsWith('KernelRuntime')
      )
        report(node, 'recreates a product Kernel runtime facade.')
      if (
        policy.main.noSafeStorage &&
        (ts.isIdentifier(node) ||
          (ts.isStringLiteral(node) && ts.isElementAccessExpression(node.parent))) &&
        node.text === 'safeStorage'
      )
        report(node, 'uses Electron safeStorage; use app-local credential storage.')
    }
    const [literal, names] = dependency(node)
    if (literal && ts.isStringLiteralLike(literal)) {
      const id = literal.text
      if (
        /^@velaros-ai\/(?:engineering|host-build|arch-guard)(?:\/|$)/u.test(id) ||
        /^@velaros-ai\/[^/]+\/(?:src|dist|impl)(?:\/|$)/u.test(id) ||
        policy.forbiddenSpecifiers?.some((pattern) => pattern.test(id))
      )
        report(literal, `imports forbidden dependency "${id}"`)
      if (forbiddenLayers[layer]?.includes(targetLayer(file, id)))
        report(literal, `crosses its process boundary through "${id}"`)
      if (
        policy.forbiddenCoreContractPattern &&
        /^@velaros-ai\/velaros\/core(?:\/types)?$/u.test(id)
      )
        for (const entry of names ?? []) {
          const name = (entry.propertyName ?? entry.name).text
          if (policy.forbiddenCoreContractPattern.test(name))
            report(entry, `imports product contract "${name}" from Core`)
        }
    }
    ts.forEachChild(node, visit)
  }
  visit(syntax)
  return errors
}
