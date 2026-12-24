# 看图能力不变量登记

每一条都是本模块对外的承诺。改动或删除任何一条，都要在差量报告里点名并说明原来的承诺为什么不对；新增一条同样要点名。
检验方式与 `packages/agent/spec/invariants.md` 相同：测试 / 类型 / 门禁 / 运行时 / 文字，`check:module-ownership` 核对每一行的检验器是否存在。

编号只增不重排。看图原来是 `velaros:files` 的 view，承诺合在 `@velaros-ai/velaros/files` 的登记表里（主要是那边的 INV-8）；拆成独立的 `velaros:images` 之后随实现搬到这里并拆细：INV-1～INV-5 接过那边的 INV-8，INV-8、INV-11～INV-14 接过那边入参、代码面、模版、模型面、门禁几条里看图的那一半；INV-6、INV-7、INV-9、INV-10 是拆出来之后新立的。

2026-09-18：`@velaros-ai/system` 整包拆掉，系统空间的看图端口成了本单元的本机看图端口（`createLocalImagePort`，macOS 上用系统自带的 sips 裁图缩图），值从只给 Node 的 `./local` 入口出。
INV-15 就是 system 原来的 INV-34，主语从「系统空间」换成本机看图端口，并把「又裁又缩的先裁后缩」写成可测的一句；门禁行 INV-14 补了「本机看图端口只在 `./local` 入口」一句。
system 原来的 INV-31（系统空间的操作表与模块清单）、INV-35（经系统空间跑一段真程序）随装配表作废：空间由产品自己装，仓库层的 `tests/capabilities/capability-templates.test.ts` 用测试装配接着核对那一份。

| 编号 | 不变量 | 检验方式 | 检验器 |
| --- | --- | --- | --- |
| INV-1 | 看图只做模型做不了的事，大多数图不用动：在上限以内（长边不超过 2000 px、base64 之后不超过 4 MB，都以 `ImageLimits` 为准，正好压线的也算以内）又没要 `region` 的图**原样交出、一个字节不动、不碰空间的缩放器**。原样交付 PNG 前核验默认图像像素流，失败报 `VALIDATION` | 测试 | `spec/acceptance.test.ts` |
| INV-2 | 按路径查看时长边或 Base64 超限才缩图；按附件 ID 取原图时，仅 Base64 超限触发缩图，就请空间的 `resizeImage` 把原字节缩到长边 2000；交回的 base64 仍超就把长边再收一截重请，有限次数，压不进去报 `VALIDATION` 并指向换更小的 `region`。条目里的 `width`、`height` 是原图的，`sent` 与格式以空间实际交回的为准 | 测试 | `spec/acceptance.test.ts` |
| INV-3 | 要了 `region` 才请空间裁（在上限以内的图也照裁）：region 按原图像素算，超出图的部分先收进图里再交给空间；整块在图外直接拒（`VALIDATION`），不请空间 | 测试 | `spec/acceptance.test.ts` |
| INV-4 | 结果里只有尺寸、没有像素：成功的条目只有 `path`、`mediaType`、原图 `width`/`height` 与实际给出的 `sent`；图经调用上下文的 `attachImage` 交出（base64，已在上限以内），按批里的顺序、每张前面一行说明（第几张、哪个文件、原图多大、要了哪一块、给出多大），失败的那张不交 | 测试 | `spec/acceptance.test.ts` |
| INV-5 | 做不了就明说，不悄悄交一张超限的图：空间没给 `resizeImage` 时，超限的图报 `PLATFORM` 并给出缩图命令（sips、ImageMagick），要 `region` 的报 `PLATFORM` 并指向先用命令裁；宿主没给 `attachImage` 时整个 view 不可用（`PLATFORM`），一个文件都不读 | 测试 | `spec/acceptance.test.ts` |
| INV-6 | 一批各算各的：某张看不了只有它那一项是失败条目 `{ path, error: { code, message } }`，path 照传入的原样，其余照常；全部失败时整个调用抛出第一个失败。错误码是通用的那一套：`VALIDATION`、`PERMISSION`、`NOT_FOUND`、`PLATFORM` | 测试 | `spec/acceptance.test.ts` |
| INV-7 | 作用域由空间注入、不由模型挑：路径怎么解析、能到哪儿、许不许看，全由 `ImageSpacePort.locate` 定——越出空间范围的（经符号链接指出去也算）那一张 `PERMISSION`，其余照常；读的是空间交回的真实文件，交给模型的写法也用空间给的 | 测试 | `spec/acceptance.test.ts` |
| INV-8 | 入参不合法由操作方法自己拦，不靠调用方：不是对象、files 不是数组、空批、超过 10 张、项未在非空 path 与 attachmentId 中恰选一项、region 不是四个有限数或宽高不是正数，一律 `VALIDATION`，整批一张都不看，不会半途崩 | 测试 | `spec/acceptance.test.ts` |
| INV-9 | 只看 PNG、JPEG、GIF、WebP，按文件头认、不看扩展名：PDF 报 `VALIDATION` 并说明文档不在这里看，文本与其他格式报 `VALIDATION` 并指向读文件的能力或先转换，头读不出来的算坏文件；目录与超过 20 MB 的文件同样只算那一张失败，太大的在读之前就拦下 | 测试 | `spec/acceptance.test.ts` |
| INV-10 | 取消时结束对在途定位、读取与缩图的等待；取消后停止定位和交出图片，整个调用抛出取消原因，取消前已交出的图片照常保留 | 测试 | `spec/acceptance.test.ts` |
| INV-11 | 代码面的 `images` 命名空间是一条真路：模型写的程序 import 生成的 `baselines/script/images.d.ts` 里的操作、过语法检查，在隔离里调到真实操作；图走代码面的图片通道、跟在结果旁边回去，调用 view 的程序拿到的只有尺寸（结果上没有像素那一格，读到的是 undefined）；全部失败时程序接得住，看得见的就是 `error.code` 与 `error.message` | 测试 | `spec/acceptance.test.ts` |
| INV-12 | 代码模版（`template.js`）是日常用法的示例程序（只是示例，模型按需要改写、不要求照着写），import 只写一次；它**整份照生成的真实声明过类型检查**，不嵌进声明，随模型面发布、按需读（`velaros:system` 的 modules.describe）。写错的模版会原样教出去，所以不许漂；在真的空间里把每个函数跑一遍、看交回的是不是它说的样子，由仓库层的 `tests/capabilities/capability-templates.test.ts` 核对 | 测试 | `spec/acceptance.test.ts` |
| INV-13 | 模型面与常量表一致：声明里写的张数、长边、base64 体积上限都与 `ImageLimits` 对得上，带单位的数字一处都不漂；view 与 read 在模型面上各只有一个入参，空间端口、调用上下文、缩图与交图的口子都不进模型面 | 测试 | `spec/acceptance.test.ts` |
| INV-14 | 分工与对外边界不塌：合同、类型、实现、工具函数各在其位，空间端口的每个方法都有操作在调；`./contracts` 入口整条引用链不碰 Node 内置模块，渲染进程可以直接加载；本机看图端口的值只在只给 Node 的 `./local` 入口 | 门禁 | `check:module-ownership` |
| INV-15 | 本机看图端口的缩图裁图在 macOS 上用系统自带的 `sips`，**裁与缩分两次调**（它不管参数顺序都先缩后裁），又裁又缩的先在原图上裁、再缩。原点裁切明确从左上角取像素。超长边的图压到上限以内，裁出来的一块不被放大。回执尺寸读自生成文件，裁切文件尺寸与裁切范围不符时拒绝交付。PNG 原件与生成文件的默认图像像素流分别核验，失败分别报 `VALIDATION` 或 `PLATFORM`。命令失败回执标明阶段。别的平台不给缩图口子，超限的图照 INV-5 明说做不了 | 测试 | `spec/acceptance.test.ts` |
| INV-16 | read 仅通过当前任务的上传端口取得原图，返回完整的 base64 与媒体类型给脚本，超过材料单页仍可解码。禁止文件路径回退，不触发展示。缺 ID、缺端口或取消时拒绝读取 | 测试 | `spec/acceptance.test.ts` |
