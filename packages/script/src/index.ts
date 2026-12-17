/** 根入口：给 Node 宿主用；起隔离进程、用 TypeScript 解析器查语法，都要 Node。 */

export type { CodeSurfaceErrorCode } from './contract/constants.js'
export {
  CodeSurfaceDiagnosticCodes,
  CodeSurfaceErrorCodes,
  CodeSurfaceLimits,
} from './contract/constants.js'
export { CodeProgramEditLimits } from './contract/constants.js'
export { ScriptOutputLimits } from './contract/constants.js'
export {
  NodeDefaultPackages,
  NodeEnvironmentVariables,
  NodeExecutionLimits,
  NodeRuntimePackagePrefix,
} from './contract/constants.js'
export type { KernelScriptSessionApi } from './contract/provides.js'
export type { ScriptPackageCompilerApi } from './contract/provides.js'
export type { ScriptContractCompilerApi } from './contract/provides.js'
export type { NodeRuntimePackagesApi } from './contract/provides.js'
export type { NodeCodeRunnerApi } from './contract/provides.js'
export type {
  CodeCapabilityCall,
  CodeCapabilityOutcome,
  CodeCapabilityPort,
  CodeRunnerApi,
  CodeSurfaceEventSink,
} from './contract/requires.js'
export type { KernelScriptSessionOptions } from './contract/requires.js'
export type { NodeCodeRunnerOptions, NodeRuntimeLease } from './contract/requires.js'
export { createCapabilityPort } from './impl/CapabilityOperationPort.js'
export type { CodeProgramCheckerApi } from './impl/CodeProgramChecker.js'
export { codeProgramChecker } from './impl/CodeProgramChecker.js'
export type { CodeSurfaceSessionApi } from './impl/CodeSurfaceSession.js'
export { createCodeSurfaceSession } from './impl/CodeSurfaceSession.js'
export { createKernelScriptSession } from './impl/KernelScriptSession.js'
export { createNodeCodeRunner } from './impl/NodeCodeRunner.js'
export type { NodeExecutableApi } from './impl/NodeExecutable.js'
export { nodeExecutable } from './impl/NodeExecutable.js'
export { nodeRuntimePackages } from './impl/NodeRuntimePackages.js'
export {
  nodeSubprocessCodeRunner,
  NodeSubprocessRunnerIsReleaseReady,
} from './impl/NodeSubprocessCodeRunner.js'
export { scriptContractCompiler } from './impl/ScriptContractCompiler.js'
export type { ScriptOutputsApi } from './impl/ScriptOutputs.js'
export { scriptOutputs } from './impl/ScriptOutputs.js'
export { scriptPackageCompiler } from './impl/ScriptPackageCompiler.js'
export { ProjectToolsFileName, ProjectToolsSource } from './utils/project-tools.js'
export { syncWorkspaceScripts } from './impl/WorkspaceScripts.js'
export type { WorkspaceScriptEntry } from './impl/WorkspaceScripts.js'
export type { WorkspaceScript } from './types/environment.js'
export type { ScriptCompiledContract } from './types/compiler.js'
export type {
  NodeRuntimeEnvironment,
  NodeRuntimePackage,
  NodeRuntimePackageReference,
  NodeRuntimeSkill,
} from './types/environment.js'
export type {
  CapabilityNamespaceOperations,
  CapabilityOperation,
  CapabilityOperationContext,
  CapabilityOperationTable,
} from './types/operations.js'
export type { CodeAttachment, CodeSurfaceOutcome } from './types/outcome.js'
export type {
  ScriptExecutionMetrics,
  ScriptOutputBlock,
  ScriptOutputCapture,
  ScriptOutputConfig,
  ScriptOutputDisplay,
  ScriptOutputEdit,
  ScriptOutputFormat,
  ScriptOutputManifest,
  ScriptOutputOptions,
  ScriptOutputPresentation,
  ScriptOutputProjection,
  ScriptOutputSummary,
  ScriptOutputType,
  ScriptOutputView,
} from './types/output.js'
export type {
  CodeRunDispatch,
  CodeRunOutcome,
  CodeRunRequest,
  HoldProgramClock,
} from './types/runner.js'
export type {
  CodeCallNotice,
  CodeProgramCheckFailure,
  CodeProgramCheckResult,
  CodeProgramCheckSuccess,
  CodeProgramDiagnostic,
  CodeProgramEdit,
  CodeProgramEditResult,
  CodeProgramFailure,
  CodeProgramRequest,
  CodeProgramResult,
  CodeProgramTargetEdit,
  CompletedCall,
  GrantedModule,
} from './types/script.js'
export type {
  ScriptModuleExportsSlice,
  ScriptModuleIndex,
  ScriptPackageDefinition,
  ScriptPackageSurface,
} from './types/script.js'
export type { NodeProcessReceipt, NodeProcessRequest, NodeProcessResult } from './types/script.js'
