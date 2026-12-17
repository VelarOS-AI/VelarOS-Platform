import { isAbsolute } from 'node:path'
import { isArray, isPlainObject, isString, Log } from '@velaros-ai/core'

/** 只传递宿主公布的绝对项目目录。未提供或格式不合法时仍可使用工作目录。 */
export function projectRoots(environment: Readonly<Record<string, string>>): string[] {
  const projects = environment.projects
  if (!projects) return []
  try {
    const roots: unknown = JSON.parse(projects)
    if (isArray(roots) && roots.every((root): root is string => isString(root) && isAbsolute(root)))
      return roots
  } catch (error) {
    Log.tag('ActRuntime').warn('解析宿主项目列表失败', error)
  }
  return []
}

/**
 * 本帧的环境：系统和架构缺省取运行时宿主，时钟始终由运行时填写。
 */
export function frameEnvironment(
  host: Optional<() => Readonly<Record<string, string>>>,
  now = new Date()
): Readonly<Record<string, string>> {
  const offset = -now.getTimezoneOffset()
  const local = new Date(now.getTime() + offset * 60_000).toISOString().slice(0, 19)
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')
  const minutes = String(Math.abs(offset) % 60).padStart(2, '0')
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long' }).format(now)
  return {
    os: process.platform,
    arch: process.arch,
    ...hostEntries(host),
    time: `${local}${offset < 0 ? '-' : '+'}${hours}:${minutes}`,
    localTime: `${local.replace('T', ' ')} ${weekday}`,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }
}

/** 读宿主条目；失败或不是文本键值时记日志并返回空。 */
function hostEntries(
  host: Optional<() => Readonly<Record<string, string>>>
): Readonly<Record<string, string>> {
  if (!host) return {}
  try {
    const entries = host()
    if (isPlainObject(entries) && Object.values(entries).every(isString)) return entries
    Log.tag('ActRuntime').warn('宿主环境条目需要是文本键值，本帧只给运行时环境')
  } catch (error) {
    Log.tag('ActRuntime').warn('读取宿主环境条目失败，本帧只给运行时环境', error)
  }
  return {}
}

/** 是否已绑定项目：宿主显式给出 projects（可能为空数组）时按它判断；未给时保持原有项目工具行为。 */
export function projectsBound(environment: Readonly<Record<string, string>>): boolean {
  if (!Object.hasOwn(environment, 'projects')) return true
  return projectRoots(environment).length > 0
}
