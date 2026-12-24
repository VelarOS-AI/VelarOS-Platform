/** 注册真实宿主适配器的行为合同，测试框架由宿主提供。 */
export declare function consoleContracts(
  test: (title: string, run: () => Promise<void>) => unknown,
  host: 'desktop' | 'workbench',
  create: (...args: never[]) => unknown
): void
