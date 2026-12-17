import { executions } from 'velaros:system'

// 不阻塞查看当前状态和中间输出（cursor 续读）
const progress = await executions.read({ executionId: '执行回执中的 executionId' })
console.log(progress)

// 需要阻塞等终态时才等待；后台执行完成会自动把结果交回后续上下文
// const done = await executions.wait({ executionId: '执行回执中的 executionId' })

// 请求停止
// await executions.stop({ executionId: '执行回执中的 executionId' })
