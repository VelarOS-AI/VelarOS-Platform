#!/usr/bin/env bun
// 用途:Kernel 架构边界哨兵。基线=零违规。
//
// Kernel 域只占一个包,src 下是仓库标准的五目录,职责由 impl / utils 的域子目录表达:
//   packages/kernel/src/contract、types    对外合同与类型(不认识任何实现)
//   packages/kernel/src/impl/runtime       进程内 Kernel runtime
//   packages/kernel/src/impl/client        serve 模式的瘦客户端
//   packages/kernel/src/impl/serve         daemon / 本机 RPC / ModStore / 启动器
//   packages/kernel/src/impl/updater       共享 Runtime 安装器
//   packages/kernel/src/impl/remote-client、remote-node   远程节点两端
//
// 八道防线:
//  ① 包集合冻结:Kernel 域只能有 packages/kernel 一个包。
//  ② host 无关:整个 Kernel 禁 import Electron / Desktop renderer/main 路径。
//  ③ 依赖方向:core → kernel 禁止;contract/types → impl/utils 禁止;
//     impl/runtime 与 utils/runtime → serve/client/updater/remote-* 禁止;impl/client → runtime/serve 禁止;
//     updater 不得触达别的切片;remote 两侧互不引用。
//  ④ 协议单一事实来源:wire schema 只能定义在 packages/kernel/src/utils/wire。
//  ⑤ 审批端口教义(宪章 §4 ApprovalPort 默认 deny):审批动词必须经 ctx.approval.*。
//  ⑥ Kernel 不得依赖任何具体能力实现(browser / workspace / memory / model 等由产品装配根注入)。
//  ⑦ 发布必须绑定精确 source/ref/tag 和同一已验明 tarball。
//  ⑧ 单内核运行语义:进程内 Kernel 与 serve 装配共用一条 capability invoker;module ABI 版本只认常量。
//
// 有意的基线变化:VELAROS_ARCH_BASELINE_UPDATE=1 bun scripts/check-arch-boundaries.mjs 重生成基线,
// 并在提交信息里说明差异。
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const HERE = dirname(fileURLToPath(import.meta.url))
const RepoRoot = resolve(HERE, '../..')
const BaselinePath = join(RepoRoot, 'baselines', 'kernel', 'arch-boundaries-baseline.json')
const UpdateBaseline = process.env.VELAROS_ARCH_BASELINE_UPDATE === '1'

const SourceExtensions = new Set(['.ts', '.tsx'])

/** Kernel 域唯一包。职责通过公开 subpath 切片表达。 */
const PublicPackages = ['kernel']

/** updater 相对 import 触达别的实现切片即违规(同层与上层都不许)。 */
const UpdaterReachesOtherSlicePattern =
  /(?:from\s+|import\s*\(|require\()\s*['"]\.{1,2}(?:\/\.\.)*\/(?:runtime|client|serve|remote-client|remote-node)(?:\/[^'"]*)?['"]/

/** Kernel 唯一源码根。 */
const KernelLibraryRoot = 'packages/kernel/src'

/** 需要 host 无关的全部源码根。 */
const HostNeutralRoots = [KernelLibraryRoot]

const ForbiddenHostImportPattern =
  /(?:from\s+|import\s*\(|require\()\s*['"](?:electron(?:\/[^'"]*)?|@electron\/[^'"]*|@velaros\/ipc(?:\/[^'"]*)?|@(?:components|features|hooks|pages|styles|shared)\/[^'"]*|@\/[^'"]*|@preload|@main\/[^'"]*)['"]/

const ApprovalVerbOnExecutionPattern =
  /(?<![A-Za-z0-9_$.])(?:this\.)?ctx\.execution(?![A-Za-z0-9_$])\s*[!?]?\s*\.\s*(awaitConfirmation(?:Decision)?)\b/

const ConcreteCapabilityImportPattern =
  /(?:from\s+|import\s*\(|require\()\s*['"]@velaros-ai\/(?:model|project|velaros|development|system|browser|agent)(?:\/[^'"]*)?['"]/

function normalizeSeparators(pathText) {
  return pathText.split('\\').join('/')
}

function collectSourceFiles(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === 'out' || entry === 'build')
      continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      out.push(...collectSourceFiles(full))
      continue
    }
    if (full.endsWith('.d.ts')) continue
    const dot = full.lastIndexOf('.')
    if (dot >= 0 && SourceExtensions.has(full.slice(dot))) out.push(full)
  }
  return out
}

// 剥注释:把 // 与 /* */ 注释段替换为等长空白(保留换行),字符串字面量内的注释符号不误剥。
function stripCodeComments(source) {
  let result = ''
  let state = 'code'
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    const next = source[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line'
        result += '  '
        i += 1
      } else if (ch === '/' && next === '*') {
        state = 'block'
        result += '  '
        i += 1
      } else {
        if (ch === "'") state = 'single'
        else if (ch === '"') state = 'double'
        else if (ch === '`') state = 'template'
        result += ch
      }
    } else if (state === 'line') {
      if (ch === '\n') {
        state = 'code'
        result += ch
      } else {
        result += ' '
      }
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code'
        result += '  '
        i += 1
      } else {
        result += ch === '\n' ? '\n' : ' '
      }
    } else {
      result += ch
      if (ch === '\\') {
        result += source[i + 1] ?? ''
        i += 1
      } else if (
        (state === 'single' && ch === "'") ||
        (state === 'double' && ch === '"') ||
        (state === 'template' && ch === '`')
      ) {
        state = 'code'
      }
    }
  }
  return result
}

function scanLines(roots, test, build) {
  const violations = []
  for (const root of roots) {
    const sourceDir = resolve(RepoRoot, root)
    if (!existsSync(sourceDir)) continue
    for (const file of collectSourceFiles(sourceDir)) {
      const relativeFile = normalizeSeparators(relative(RepoRoot, file))
      const lines = stripCodeComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, index) => {
        const match = test(line)
        if (!match) return
        violations.push(build(relativeFile, index + 1, match, line))
      })
    }
  }
  return violations
}

/** 从语法树读取模块引用，保留合同登记所需的具名类型导入和转发信息。 */
function scanModuleReferences(repositoryRoot, roots, test, build) {
  const violations = []
  for (const root of roots) {
    for (const file of collectSourceFiles(resolve(repositoryRoot, root))) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
      const relativeFile = normalizeSeparators(relative(repositoryRoot, file))
      function visit(node) {
        let literal
        let namedTypeOnly = false
        if (ts.isImportDeclaration(node)) {
          literal = node.moduleSpecifier
          const clause = node.importClause
          namedTypeOnly =
            clause?.isTypeOnly && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
        } else if (ts.isExportDeclaration(node)) {
          literal = node.moduleSpecifier
          namedTypeOnly =
            node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          literal = node.argument.literal
        } else if (ts.isExternalModuleReference(node)) {
          literal = node.expression
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
        ) {
          literal = node.arguments[0]
        }
        if (
          literal &&
          ts.isStringLiteralLike(literal) &&
          test(literal.text, relativeFile, namedTypeOnly)
        ) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
          violations.push(build(relativeFile, line))
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
  }
  return violations
}

// —— 防线① 包集合冻结 ——
// VelarOS-Platform 单版本火车:packages/ 是全平台包的公共家,冻结面从「整个 packages/」收敛为
// 「Kernel 域的包集合」。域包清单单源 = 仓根 package.json 的 velaros.domainPackages.kernel;
// 两处必须一致,新增 Kernel 包要同时登记 PublicPackages 与该清单,漏登即红。
const DomainPackageDirectories =
  JSON.parse(readFileSync(join(RepoRoot, 'package.json'), 'utf8')).velaros?.domainPackages
    ?.kernel ?? []

function scanPackageSet() {
  const owned = new Set(PublicPackages)
  const registered = new Set(DomainPackageDirectories)
  const actual = readdirSync(resolve(RepoRoot, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    // 只看本域:已登记的,加上任何未登记却自称 kernel / kernel-* 的偷渡包。
    .filter((name) => registered.has(name) || /^kernel(?:-|$)/u.test(name))
    .sort()
  const unregistered = [...owned].filter((name) => !registered.has(name))
  const unexpected = [
    ...actual.filter((name) => !owned.has(name)),
    ...unregistered.map((name) => `${name}(未登记进仓根 velaros.domainPackages.kernel)`),
  ]
  const missing = [...owned].filter((name) => !actual.includes(name))
  const violations = []
  if (unexpected.length > 0) {
    violations.push({
      rule: 'kernel-package-set',
      fingerprint: `kernel-package-set::unexpected::${unexpected.join(',')}`,
      message: `Kernel 域只应包含 packages/kernel,发现额外包:${unexpected.join(', ')}。内部职责请收进 @velaros-ai/kernel 的五个入口。`,
    })
  }
  if (missing.length > 0) {
    violations.push({
      rule: 'kernel-package-set',
      fingerprint: `kernel-package-set::missing::${missing.join(',')}`,
      message: `Kernel 域唯一包缺失:${missing.join(', ')}。`,
    })
  }
  return violations
}

// —— 防线② host 无关 ——
function scanHostNeutrality() {
  return scanLines(
    HostNeutralRoots,
    (line) => ForbiddenHostImportPattern.test(line),
    (file, line) => ({
      rule: 'kernel-host-neutrality',
      fingerprint: `kernel-host-neutrality::${file}:${line}`,
      message: `${file}:${line}: Kernel 必须 host 无关,禁止 import electron/@electron 或 Desktop 传输与 renderer/main 路径。`,
    })
  )
}

// —— 防线③ 依赖方向 ——
const KernelPackage = '@velaros-ai/kernel'

function isKernelPackage(specifier) {
  return specifier === KernelPackage || specifier.startsWith(`${KernelPackage}/`)
}

function importsKernelSlice(specifier, file, slices) {
  if (!specifier.startsWith('.')) return false
  const target = posix.normalize(posix.join(posix.dirname(file), normalizeSeparators(specifier)))
  return slices.some((slice) => {
    const root = `${KernelLibraryRoot}/${slice}`
    return target === root || target.startsWith(`${root}/`)
  })
}

export function scanKernelImportBoundaries(repositoryRoot) {
  // provides 中对已登记实现接口的具名类型引用属于合同登记。
  return [
    ...scanModuleReferences(
      repositoryRoot,
      [`${KernelLibraryRoot}/contract`, `${KernelLibraryRoot}/types`],
      (specifier, file, namedTypeOnly) => {
        if (
          isKernelPackage(specifier) ||
          /\/src\/(?:rpc|daemon|launcher|internal)(?:\/|$)/.test(specifier)
        )
          return true
        if (importsKernelSlice(specifier, file, ['utils'])) return true
        return (
          importsKernelSlice(specifier, file, ['impl']) &&
          !(namedTypeOnly && file === `${KernelLibraryRoot}/contract/provides.ts`)
        )
      },
      (file, line) => ({
        rule: 'contracts-dependency-direction',
        fingerprint: `contracts-dependency-direction::${file}:${line}`,
        message: `${file}:${line}: Kernel 的 contract 与 types 不得依赖 impl 与 utils。`,
      })
    ),
    // 瘦客户端只依赖合同与 utils，不能绕回进程内内核或 serve 实现。
    ...scanModuleReferences(
      repositoryRoot,
      [`${KernelLibraryRoot}/impl/client`],
      (specifier, file) =>
        isKernelPackage(specifier) ||
        importsKernelSlice(specifier, file, ['impl/runtime', 'impl/serve']),
      (file, line) => ({
        rule: 'client-dependency-direction',
        fingerprint: `client-dependency-direction::${file}:${line}`,
        message: `${file}:${line}: Kernel 瘦客户端只能依赖合同与 utils，不得依赖进程内内核或 serve。`,
      })
    ),
  ]
}

function importsPackage(line, names) {
  const pattern = new RegExp(
    `(?:from\\s+|import\\s*\\(|require\\()\\s*['"](?:${names.join('|')})(?:/[^'"]*)?['"]`
  )
  return pattern.test(line)
}

function scanDependencyDirection() {
  const violations = scanKernelImportBoundaries(RepoRoot)

  // Core 是无领域语义的共享 primitives,Kernel 只能单向依赖 Core。
  violations.push(
    ...scanLines(
      ['packages/core/src'],
      (line) => importsPackage(line, ['@velaros-ai/kernel']),
      (file, line) => ({
        rule: 'core-kernel-independence',
        fingerprint: `core-kernel-independence::${file}:${line}`,
        message: `${file}:${line}: Core 是共享 primitives,不得依赖 Kernel。`,
      })
    )
  )

  // 进程内内核在最底层,不得反向依赖接入与部署组合。
  violations.push(
    ...scanLines(
      ['packages/kernel/src/impl/runtime', 'packages/kernel/src/utils/runtime'],
      (line) =>
        importsPackage(line, [
          '@velaros-ai/kernel/client',
          '@velaros-ai/kernel/serve',
          '@velaros-ai/kernel/remote',
        ]) ||
        /(?:from\s+|import\s*\(|require\()\s*['"]\.\.(?:\/\.\.)*\/(?:client|serve|updater|remote-client|remote-node|rpc)(?:\/[^'"]*)?['"]/.test(
          line
        ),
      (file, line) => ({
        rule: 'runtime-dependency-direction',
        fingerprint: `runtime-dependency-direction::${file}:${line}`,
        message: `${file}:${line}: Kernel 的进程内内核不得依赖 client、serve、updater 或远程节点两端。`,
      })
    )
  )

  // updater 只负责字节、签名与版本指针,不得触达别的实现切片。
  violations.push(
    ...scanLines(
      ['packages/kernel/src/impl/updater', 'packages/kernel/src/utils/updater'],
      (line) =>
        UpdaterReachesOtherSlicePattern.test(line) ||
        importsPackage(line, [
          '@velaros-ai/kernel',
          '@velaros-ai/kernel/client',
          '@velaros-ai/kernel/contracts',
          '@velaros-ai/kernel/serve',
          '@velaros-ai/kernel/remote',
        ]),
      (file, line) => ({
        rule: 'updater-dependency-direction',
        fingerprint: `updater-dependency-direction::${file}:${line}`,
        message: `${file}:${line}: Kernel updater 不得依赖别的实现切片。`,
      })
    )
  )

  // 远程节点两端互不引用:共用的只许放在 utils/remote/。
  for (const [side, other] of [
    ['remote-client', 'remote-node'],
    ['remote-node', 'remote-client'],
  ]) {
    violations.push(
      ...scanLines(
        [`packages/kernel/src/impl/${side}`],
        (line) =>
          new RegExp(
            `(?:from\\s+|import\\s*\\(|require\\()\\s*['"]\\.\\.(?:\\/\\.\\.)*\\/${other}(?:\\/[^'"]*)?['"]`
          ).test(line),
        (file, line) => ({
          rule: 'remote-sides-independence',
          fingerprint: `remote-sides-independence::${file}:${line}`,
          message: `${file}:${line}: 远程节点两端互不引用,共用的放 utils/remote/。`,
        })
      )
    )
  }

  // package.json 层面的 Core 反向依赖同样是违规。
  const manifestBans = { core: ['@velaros-ai/kernel'] }
  for (const [packageName, banned] of Object.entries(manifestBans)) {
    const manifestPath = resolve(RepoRoot, 'packages', packageName, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const dependencyName of Object.keys(manifest[section] ?? {})) {
        if (!banned.includes(dependencyName)) continue
        violations.push({
          rule: 'package-dependency-direction',
          fingerprint: `package-dependency-direction::packages/${packageName}/package.json::${section}::${dependencyName}`,
          message: `packages/${packageName}/package.json: ${section} 不得声明 ${dependencyName}(依赖方向反了)。`,
        })
      }
    }
  }

  return violations
}

// —— 防线④ 协议单一事实来源 ——
function scanProtocolSingleSource() {
  const violations = []

  const protocolHome = resolve(RepoRoot, KernelLibraryRoot, 'utils', 'wire')
  if (!existsSync(protocolHome)) {
    violations.push({
      rule: 'protocol-single-source',
      fingerprint: 'protocol-single-source::missing-home',
      message: `wire 协议实现目录 ${KernelLibraryRoot}/utils/wire 不存在;协议必须有唯一实现处。`,
    })
    return violations
  }

  // 协议 zod schema 只能定义在唯一实现处;别处重新定义 wire schema 即为复制协议。
  const wireSchemaDefinition =
    /export\s+const\s+\w*(?:Handshake|CapabilityCall|ModuleDescriptor|ScopeRef|ResourceRef|CapabilityToken)\w*Schema\s*=/
  for (const file of collectSourceFiles(resolve(RepoRoot, KernelLibraryRoot))) {
    if (file.startsWith(`${protocolHome}${sep}`)) continue
    const relativeFile = normalizeSeparators(relative(RepoRoot, file))
    const lines = stripCodeComments(readFileSync(file, 'utf8')).split('\n')
    lines.forEach((line, index) => {
      if (!wireSchemaDefinition.test(line)) return
      violations.push({
        rule: 'protocol-single-source',
        fingerprint: `protocol-single-source::duplicate::${relativeFile}:${index + 1}`,
        message: `${relativeFile}:${index + 1}: wire schema 只能定义在 ${KernelLibraryRoot}/utils/wire。`,
      })
    })
  }

  return violations
}

// —— 防线⑤ 审批端口教义 ——
function scanApprovalPort() {
  return scanLines(
    HostNeutralRoots,
    (line) => ApprovalVerbOnExecutionPattern.exec(line),
    (file, line, match) => ({
      rule: 'require-approval-port',
      fingerprint: `require-approval-port::${file}:${line}::${match[1]}`,
      message: `${file}:${line}: 审批动词 \`${match[1]}\` 写在 \`ctx.execution\` 接收面上;审批必须经 \`ctx.approval.${match[1]}(...)\`(宪章 §4 ApprovalPort 默认 deny)。`,
    })
  )
}

// —— 防线⑥ 不得依赖具体能力实现 ——
function scanConcreteCapabilityDirection() {
  const violations = scanLines(
    HostNeutralRoots,
    (line) => ConcreteCapabilityImportPattern.test(line),
    (file, line) => ({
      rule: 'concrete-capability-direction',
      fingerprint: `concrete-capability-direction::${file}:${line}`,
      message: `${file}:${line}: Kernel 不得 import 具体能力实现;请由能力包反向依赖 Kernel 并在产品装配根注入。`,
    })
  )

  for (const packageName of PublicPackages) {
    const manifestPath = resolve(RepoRoot, 'packages', packageName, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    for (const section of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      for (const dependencyName of Object.keys(manifest[section] ?? {})) {
        if (!ConcreteCapabilityImportPattern.test(`from '${dependencyName}'`)) continue
        violations.push({
          rule: 'concrete-capability-direction',
          fingerprint: `concrete-capability-direction::packages/${packageName}/package.json::${section}::${dependencyName}`,
          message: `packages/${packageName}/package.json: Kernel 不得在 ${section} 声明具体能力 ${dependencyName}。`,
        })
      }
    }
  }
  return violations
}

// —— 防线⑦ 发布必须绑定精确源码身份并发布已验明的同一 tarball ——
//
// The Kernel gate independently verifies the canonical release workflow, source identity,
// and tarball publication markers. This deliberate redundancy prevents a weakened release
// helper from weakening its own verifier at the same time.
function scanReleaseIdentityBoundary() {
  const violations = []
  const expectedWorkflowFiles = [
    'ci.yml',
    'codeql.yml',
    'foundation-consumer.yml',
    'release-packages.yml',
  ]
  const setupBun = 'uses: ./.github/actions/setup-bun'
  const actualWorkflowFiles = readdirSync(resolve(RepoRoot, '.github/workflows'), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && /\.ya?ml$/u.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  if (JSON.stringify(actualWorkflowFiles) !== JSON.stringify(expectedWorkflowFiles)) {
    violations.push({
      rule: 'release-artifact-identity',
      fingerprint: `release-artifact-identity::workflow-allowlist::${actualWorkflowFiles.join(',')}`,
      message: `.github/workflows: 只允许已审查的工作流 ${expectedWorkflowFiles.join(', ')}；实际为 ${actualWorkflowFiles.join(', ') || '空'}。`,
    })
  }
  for (const workflowFile of expectedWorkflowFiles) {
    const workflowPath = resolve(RepoRoot, '.github/workflows', workflowFile)
    if (!existsSync(workflowPath)) continue
    const source = readFileSync(workflowPath, 'utf8').replaceAll('\r\n', '\n')
    const triggerDeclarations = source.match(/^on:.*$/gmu) ?? []
    const expectedTrigger = workflowFile === 'codeql.yml' ? 'on: []' : 'on:'
    if (triggerDeclarations.length === 1 && triggerDeclarations[0] === expectedTrigger) continue
    violations.push({
      rule: 'release-artifact-identity',
      fingerprint: `release-artifact-identity::workflow-trigger::${workflowFile}`,
      message: `.github/workflows/${workflowFile}: 必须且只能声明 ${expectedTrigger}。`,
    })
  }
  const contracts = [
    {
      file: '.github/workflows/release-packages.yml',
      markers: [
        'name: Release packages',
        'workflow_dispatch:',
        "github.repository == 'VelarOS-AI/VelarOS-Platform' && github.ref == 'refs/heads/main'",
        'ref: refs/tags/${{ inputs.tag }}',
        'fetch-depth: 0',
        'persist-credentials: false',
        setupBun,
        'contents: write',
        'GH_TOKEN: ${{ secrets.PLATFORM_RELEASE_TOKEN || github.token }}',
        'run: bun run release:github "$RELEASE_TAG"',
        'cancel-in-progress: false',
      ],
      forbiddenMarkers: [
        'push:',
        'pull_request',
        'secrets[',
        'secrets: inherit',
        'packages: write',
        '--skip-build',
        'continue-on-error:',
      ],
      forbiddenPatterns: [/secrets\.(?!PLATFORM_RELEASE_TOKEN\b)/u],
    },
    {
      file: '.github/workflows/ci.yml',
      markers: [
        'name: CI',
        'pull_request:',
        'contents: read',
        'persist-credentials: false',
        setupBun,
        'bun install --frozen-lockfile',
        'bun run check',
      ],
      forbiddenMarkers: [
        'pull_request_target:',
        'contents: write',
        'secrets.',
        'continue-on-error:',
      ],
    },
    {
      file: '.github/workflows/foundation-consumer.yml',
      markers: [
        'name: Foundation Linux consumer',
        'workflow_dispatch:',
        'contents: read',
        'persist-credentials: false',
        setupBun,
        'bun install --frozen-lockfile',
        'bun run check:unified-platform',
      ],
      forbiddenMarkers: [
        'push:',
        'pull_request',
        'schedule:',
        'contents: write',
        'packages: write',
        'secrets.',
        'continue-on-error:',
      ],
    },
    {
      file: '.github/actions/setup-bun/action.yml',
      markers: [
        'using: composite',
        "node --test (Join-Path $env:GITHUB_ACTION_PATH 'setup-bun.test.mjs')",
        "node (Join-Path $env:GITHUB_ACTION_PATH 'setup-bun.mjs')",
      ],
    },
    {
      file: '.github/actions/setup-bun/setup-bun.mjs',
      markers: [
        "new URL('../../../package.json', import.meta.url)",
        'https://api.github.com/repos/oven-sh/bun/releases',
        "'application/octet-stream'",
        "createHash('sha256')",
        '!== asset.digest',
        "['--version']",
        'installed !== version',
      ],
    },
    {
      file: '.github/workflows/codeql.yml',
      markers: [
        'name: "[DISABLED] CodeQL (local only)"',
        'on: []',
        'permissions: {}',
        'if: ${{ false }}',
        'local `bun run check` gate',
      ],
      forbiddenMarkers: [
        'pull_request:',
        'push:',
        'schedule:',
        'github/codeql-action',
        'security-events:',
        'workflow_dispatch:',
      ],
    },
    {
      file: '.github/dependabot.yml',
      markers: ['updates: []'],
      forbiddenMarkers: ['package-ecosystem: github-actions'],
    },
    {
      file: 'scripts/release/verify-release-ref.mjs',
      markers: [
        'parseReleaseArguments(',
        'assertLocalReleaseIdentity({',
        'resolveReleaseSelection(rootManifest, ordered, localTag)',
        'tag: localTag',
        "selection.kind === 'unknown'",
      ],
      forbiddenMarkers: ['process.env.GITHUB_', 'workflow_dispatch', 'eventName'],
    },
    {
      file: 'scripts/release/publish-packages.mjs',
      markers: [
        "runForOutput('git', ['rev-parse', 'HEAD'], root)",
        "['status', '--porcelain', '--untracked-files=all']",
        'const requestedTag = localTag ?? `v${rootManifest.version}`',
        'if (!dryRun) assertLocalIdentity()',
        'safePackPackage({',
        'destination: packDirectory,',
        'packageDirectory: item.directory,',
        'sourceSha,',
        'fileName: tarballs[0]',
        'sizeBytes:',
        "sha256: createHash('sha256')",
        "'publish',\n      tarballPath,",
        'runLocalReleaseChecks({',
        "['release', 'upload', releaseTag, tarballPath]",
        "['release', 'edit', releaseTag, '--draft=false']",
      ],
      forbiddenMarkers: ['process.env.GITHUB_', 'expectedRef'],
    },
    {
      file: 'package.json',
      markers: [
        '"release:verify": "node scripts/release/verify-release-ref.mjs --local-tag"',
        '"release:local": "node scripts/release/publish-packages.mjs --local-tag"',
        '"release:github": "node scripts/release/publish-packages.mjs --github-release --local-tag"',
      ],
      forbiddenMarkers: ['GITHUB_EVENT_NAME', 'GITHUB_REF_NAME', 'GITHUB_SHA'],
    },
  ]

  for (const contract of contracts) {
    const contractPath = resolve(RepoRoot, contract.file)
    if (!existsSync(contractPath)) {
      violations.push({
        rule: 'release-artifact-identity',
        fingerprint: `release-artifact-identity::missing::${contract.file}`,
        message: `${contract.file}: 发布身份门文件缺失。`,
      })
      continue
    }
    const source = readFileSync(contractPath, 'utf8').replaceAll('\r\n', '\n')
    const missing = contract.markers.filter((marker) => !source.includes(marker))
    const forbidden = (contract.forbiddenMarkers ?? []).filter((marker) => source.includes(marker))
    forbidden.push(
      ...(contract.forbiddenPatterns ?? [])
        .filter((pattern) => pattern.test(source))
        .map((pattern) => pattern.source)
    )
    if (missing.length === 0 && forbidden.length === 0) continue
    violations.push({
      rule: 'release-artifact-identity',
      fingerprint: `release-artifact-identity::${contract.file}`,
      message: `${contract.file}: 发布策略门不完整，缺失=${missing.join(', ') || '无'}，禁用标记=${forbidden.join(', ') || '无'}。`,
    })
  }
  return violations
}

// —— 防线⑧ 进程内 / serve 共用一条运行语义 ——
function scanRuntimeSinglePath() {
  const violations = []
  const packageSourceRoots = readdirSync(resolve(RepoRoot, 'packages'), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}/src`)
  const allowedHostConstructors = new Set([
    'packages/kernel/src/impl/runtime/Kernel.ts',
    'packages/kernel/src/impl/serve/KernelDaemonAssembly.ts',
  ])

  for (const file of collectSourceFiles(resolve(RepoRoot, KernelLibraryRoot))) {
    const relativeFile = normalizeSeparators(relative(RepoRoot, file))
    const source = stripCodeComments(readFileSync(file, 'utf8'))
    if (/new\s+KernelModuleHost\s*\(/u.test(source) && !allowedHostConstructors.has(relativeFile)) {
      violations.push({
        rule: 'kernel-runtime-single-path',
        fingerprint: `kernel-runtime-single-path::host-constructor::${relativeFile}`,
        message: `${relativeFile}: KernelModuleHost 只能由公共 Kernel 或 serve 组合根构造。`,
      })
    }
  }

  const sharedInvocationContracts = [
    {
      file: 'packages/kernel/src/impl/runtime/Kernel.ts',
      marker: 'new KernelCapabilityInvoker(this.host)',
    },
    {
      file: 'packages/kernel/src/impl/serve/KernelService.ts',
      marker: 'new KernelCapabilityInvoker(options.host)',
    },
  ]
  for (const contract of sharedInvocationContracts) {
    const source = readFileSync(resolve(RepoRoot, contract.file), 'utf8')
    if (source.includes(contract.marker)) continue
    violations.push({
      rule: 'kernel-runtime-single-path',
      fingerprint: `kernel-runtime-single-path::missing-invoker::${contract.file}`,
      message: `${contract.file}: 进程内与 serve 调用面必须复用 KernelCapabilityInvoker。`,
    })
  }

  violations.push(
    ...scanLines(
      packageSourceRoots,
      (line) => /\bapiVersion\s*:\s*1\b/u.test(line),
      (file, line) => ({
        rule: 'kernel-module-api-version-single-source',
        fingerprint: `kernel-module-api-version-single-source::${file}:${line}`,
        message: `${file}:${line}: module apiVersion 必须引用 KernelVersionAxes.moduleApi,禁止复制数字版本。`,
      })
    )
  )

  return violations
}

function loadBaseline() {
  if (!existsSync(BaselinePath)) return new Set()
  const parsed = JSON.parse(readFileSync(BaselinePath, 'utf8'))
  return new Set(parsed.fingerprints ?? [])
}

function main() {
  const violations = [
    ...scanPackageSet(),
    ...scanHostNeutrality(),
    ...scanDependencyDirection(),
    ...scanProtocolSingleSource(),
    ...scanApprovalPort(),
    ...scanConcreteCapabilityDirection(),
    ...scanReleaseIdentityBoundary(),
    ...scanRuntimeSinglePath(),
  ]
  const currentFingerprints = violations.map((v) => v.fingerprint).sort()

  if (UpdateBaseline) {
    writeFileSync(
      BaselinePath,
      `${JSON.stringify(
        {
          version: 2,
          purpose:
            'Kernel 单包子路径边界(package set + host neutrality + dependency direction + protocol single source + approval port + concrete capability injection + release identity + runtime single path);基线必须保持零。',
          generatedAt: new Date().toISOString(),
          fingerprints: currentFingerprints,
        },
        null,
        2
      )}\n`
    )
    console.log(`[arch-boundaries] baseline 已重生成:${currentFingerprints.length} 条冻结指纹。`)
    return
  }

  const baseline = loadBaseline()
  const fresh = violations.filter((v) => !baseline.has(v.fingerprint))
  if (fresh.length === 0) {
    const exempt = currentFingerprints.length
    console.log(
      `[arch-boundaries] 通过。包集合 + host 无关 + 依赖方向 + 协议单一事实来源 + 审批端口 + 能力注入 + 发布身份 + 单内核运行语义:0 条新违规${
        exempt > 0 ? `(${exempt} 条存量入基线冻结)` : '(现状零违规)'
      }。`
    )
    return
  }

  console.error(`[arch-boundaries] 失败:${fresh.length} 条新违规(基线只减不增):`)
  for (const v of fresh) console.error(`  [${v.rule}] ${v.message}`)
  console.error(
    '\n若为有意的架构变化,修复违规;确需入基线时 VELAROS_ARCH_BASELINE_UPDATE=1 bun scripts/check-arch-boundaries.mjs 重生成并在提交信息说明。'
  )
  process.exit(1)
}

if (import.meta.main) main()
