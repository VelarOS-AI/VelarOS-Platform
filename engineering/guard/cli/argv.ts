interface ParsedArgs {
  command: string
  positionals: string[]
  options: Record<string, string | boolean | string[]>
}

/** 参数基数是解析和拼写诊断的唯一来源；布尔开关不消费后面的文件名。 */
const OptionKinds = {
  base: 'value',
  'baseline-path': 'value',
  'by-tag': 'boolean',
  changed: 'boolean',
  config: 'value',
  diff: 'boolean',
  'dry-run': 'boolean',
  'fail-on-stale': 'boolean',
  file: 'repeatable',
  fix: 'boolean',
  force: 'boolean',
  format: 'repeatable',
  help: 'boolean',
  'ids-only': 'boolean',
  json: 'boolean',
  'log-level': 'value',
  'no-baseline': 'boolean',
  'no-fix': 'boolean',
  'no-warn-stale-baseline': 'boolean',
  only: 'repeatable',
  out: 'value',
  root: 'value',
  skip: 'repeatable',
  staged: 'boolean',
  tag: 'repeatable',
} as const

/** 未知选项在加载配置或写盘之前拒绝；常见连字符拼写错误附上准确建议。 */
function optionKind(key: string): (typeof OptionKinds)[keyof typeof OptionKinds] {
  if (Object.hasOwn(OptionKinds, key)) return OptionKinds[key as keyof typeof OptionKinds]
  const flatten = (value: string): string => value.replaceAll(/[-_]/g, '').toLowerCase()
  const suggestion = Object.keys(OptionKinds).find((known) => flatten(known) === flatten(key))
  throw new Error(
    `arch-guard: unknown option \`--${key}\`.${suggestion ? ` Did you mean \`--${suggestion}\`?` : ''}`
  )
}

/** 零依赖参数解析；单值重复、缺值和非法布尔值当场失败，不猜测用户意图。 */
function parseArgs(argv: readonly string[]): ParsedArgs {
  let command = 'run'
  let consumedCommand = false
  const positionals: string[] = []
  const options: ParsedArgs['options'] = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (!token.startsWith('--')) {
      if (!consumedCommand) {
        command = token
        consumedCommand = true
      } else positionals.push(token)
      continue
    }
    const equalsIndex = token.indexOf('=')
    const key = token.slice(2, equalsIndex === -1 ? undefined : equalsIndex)
    const kind = optionKind(key)
    const inline = equalsIndex === -1 ? undefined : token.slice(equalsIndex + 1)
    let value: string | boolean
    if (kind === 'boolean') {
      if (inline !== undefined && inline !== 'true' && inline !== 'false')
        throw new Error(`arch-guard: --${key} expects true or false, not "${inline}".`)
      value = inline !== 'false'
    } else {
      const supplied = inline ?? argv[index + 1]
      if (supplied === undefined || supplied.length === 0 || supplied.startsWith('--'))
        throw new Error(`arch-guard: --${key} requires a value.`)
      value = supplied
      if (inline === undefined) index += 1
    }
    const previous = options[key]
    if (previous !== undefined && kind !== 'repeatable')
      throw new Error(`arch-guard: --${key} may only be supplied once.`)
    if (kind === 'repeatable' && typeof value === 'string') {
      options[key] = [...toStringArray(previous), value]
    } else options[key] = value
  }
  return { command, positionals, options }
}

function toStringArray(value: string | boolean | string[] | undefined): string[] {
  if (value === undefined || typeof value === 'boolean') return []
  return Array.isArray(value) ? value : [value]
}

function toBoolean(value: string | boolean | string[] | undefined): boolean {
  return value === true
}

function toString(value: string | boolean | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** --no-fix 优先；未指定时沿用配置文件。 */
function resolveCliFix(args: ParsedArgs): boolean | undefined {
  if (toBoolean(args.options['no-fix'])) return false
  return typeof args.options.fix === 'boolean' ? args.options.fix : undefined
}

export { parseArgs, resolveCliFix, toBoolean, toString, toStringArray }
export type { ParsedArgs }
