import { list, search, load } from 'velaros:features'
console.log(await list())
console.log(await search({query:'可视化图表',limit:5}))
// 只加载当前任务需要的能力，使用实际目录返回的稳定身份。
console.log(await load({ id: 'visualization' }))
