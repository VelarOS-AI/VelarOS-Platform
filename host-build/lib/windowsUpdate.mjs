// 用途：在 Windows 上用真实 Electron 进程验证 ZIP 下载、退出替换与数据保留。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  symlink,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { pathToFileURL } from 'node:url'

const ProbeIdleTimeout = 180_000
const ProbeTotalTimeout = 15 * 60_000
const ProbeProgressPrefix = 'VELAROS_UPDATE_PROBE_PROGRESS '

/** The clock advances only when the download or a preparation stage reports new work. */
export function windowsUpdateProbeTimeout(started, lastProgress, now) {
  if (now - started >= ProbeTotalTimeout) return 'total'
  if (now - lastProgress >= ProbeIdleTimeout) return 'idle'
  return null
}
/** 注入实际产品采用的 Electron、打包器与收据布局。 */
export async function verifyWindowsArchiveUpdate({
  build,
  yaml,
  require,
  appId,
  executable,
  ownerFile,
}) {
  const { createPackage } = require('@electron/asar')
  if (process.platform !== 'win32') throw new Error('This probe requires native Windows.')
  const [unpackedPath, zipPath, sourcePath] = process.argv
    .slice(2, 5)
    .map((value) => resolve(value))
  const installOnQuit = process.argv[5] === 'on-quit'
  if (!sourcePath) throw new Error('Expected unpacked application, update ZIP and updater source.')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'velaros-update-e2e-中文 ')))
  const installed = join(root, 'Application')
  const profile = join(root, 'User Data')
  const harness = join(root, 'Harness')
  const receiptDirectory = join(profile, 'windows-update-cleanup')
  const startupLog = join(root, 'startup.log')
  const requests = []
  const info = JSON.parse(
    await readFile(join(unpackedPath, 'windows-update-manifest.json'), 'utf8')
  )
  assert.equal(info.executable, executable)
  assert.equal(info.appId, appId)
  const zipName = basename(zipPath)
  async function hash(file, algorithm = 'sha256', encoding = 'hex') {
    const result = createHash(algorithm)
    for await (const bytes of createReadStream(file)) result.update(bytes)
    return result.digest(encoding)
  }
  const metadata = yaml.dump({
    version: info.version,
    files: [
      { url: 'must-not-download-setup.exe', sha512: Buffer.alloc(64).toString('base64'), size: 1 },
      {
        url: zipName,
        sha512: await hash(zipPath, 'sha512', 'base64'),
        size: (await stat(zipPath)).size,
      },
    ],
  })
  const server = createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    requests.push(pathname)
    if (pathname === '/latest.yml') response.end(metadata)
    else if (pathname === `/${zipName}`) {
      response.setHeader('Content-Length', String(zipSize))
      createReadStream(zipPath).pipe(response)
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  const zipSize = (await stat(zipPath)).size
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let child
  let childClosed
  let completedUpdate
  let output = ''
  try {
    await cp(unpackedPath, installed, { recursive: true })
    await Promise.all([mkdir(profile), mkdir(harness)])
    const temporaryAlias = join(root, 'Temporary Alias')
    if (ownerFile) {
      const temporaryDirectory = join(root, 'Temporary Files')
      await mkdir(temporaryDirectory)
      await symlink(temporaryDirectory, temporaryAlias, 'junction')
      await mkdir(join(installed, 'data'), { recursive: true })
      await writeFile(join(installed, 'data', 'history.json'), 'keep installed data')
    }

    await writeFile(join(profile, 'conversations.json'), 'keep my conversation')
    await writeFile(join(installed, 'Uninstall fixture.exe'), 'keep uninstaller')
    await writeFile(join(installed, 'user-note.txt'), 'keep extra file')
    // 旧版夹具使用同版本 Electron 引擎，允许装载测试入口；更新目标始终是原始发行 ZIP。
    await copyFile(require('electron'), join(installed, info.executable))
    await writeFile(
      join(harness, 'package.json'),
      JSON.stringify({ name: 'update-probe', version: '0.0.0', main: 'main.cjs' })
    )
    const configPath = join(root, 'update.yml')
    await writeFile(
      configPath,
      yaml.dump({
        provider: 'generic',
        url: `http://127.0.0.1:${server.address().port}/`,
        updaterCacheDirName: `velaros-probe-${basename(root)}`,
      })
    )
    await writeFile(
      join(harness, 'main.cjs'),
      `const fs = require('node:fs');
     const { app } = require('electron');
     const { format } = require('node:util');
     const log = (...args) => fs.appendFileSync(${JSON.stringify(startupLog)}, format(...args) + String.fromCharCode(10));
     console.log = console.warn = console.error = log;
     process.on('uncaughtException', error => { log(error); app.exit(1); });
     process.on('unhandledRejection', error => { log(error); app.exit(1); });
     log('Windows updater probe started');
     require('./updater.cjs');`
    )
    await build({
      stdin: {
        resolveDir: process.cwd(),
        contents: `
        import { app } from 'electron';
        import { WindowsArchiveUpdater } from ${JSON.stringify(sourcePath)};
        app.setPath('userData', ${JSON.stringify(profile)});
        app.whenReady().then(async () => {
          const updater = new WindowsArchiveUpdater(${JSON.stringify({
            appId: info.appId,
            executable: join(installed, info.executable),
            maintenanceFile: join(installed, 'resources/windows-maintenance.ps1'),
            workerFile: join(installed, 'resources/windows-update.cjs'),
            userDataDirectory: profile,
            ...(ownerFile ? {} : { dataRoot: join(installed, 'data') }),
          })});
          updater.on('error', error => { console.error(error); app.exit(1); });
          let lastProgress = '';
          const report = (phase, step, percent) => {
            if (!Number.isFinite(percent)) return;
            const value = JSON.stringify({ phase, step, percent: Math.floor(percent) });
            if (value === lastProgress) return;
            lastProgress = value;
            process.stdout.write(${JSON.stringify(ProbeProgressPrefix)} + value + '\\n');
          };
          updater.on('download-progress', progress => report('download', '', progress.percent));
          updater.subscribePreparationProgress?.(progress =>
            report(progress.phase, progress.step ?? '', progress.percent)
          );
          updater.updateConfigPath = ${JSON.stringify(configPath)};
          updater.setFeedURL(${JSON.stringify(`http://127.0.0.1:${server.address().port}/`)});
          updater.autoDownload = false;
          updater.autoInstallOnAppQuit = ${installOnQuit};
          updater.autoRunAppAfterInstall = false;
          const result = await updater.checkForUpdates();
          if (!result?.isUpdateAvailable) throw Error('Update was not found');
          const files = await updater.downloadUpdate();
          if (!files[0]?.endsWith('.zip')) throw Error('Downloaded Setup instead of ZIP');
          console.log('ZIP downloaded and prepared');
          ${installOnQuit ? 'app.quit();' : 'updater.quitAndInstall(true, false);'}
        }).catch(error => { console.error(error); app.exit(1); });
      `,
      },
      outfile: join(harness, 'updater.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      define: {
        'import.meta.url': JSON.stringify(
          pathToFileURL(join(installed, 'resources/app.asar/updater.cjs')).href
        ),
      },
      external: ['electron'],
    })
    await rm(join(installed, 'resources/app.asar'))
    await createPackage(harness, join(installed, 'resources/app.asar'))
    child = spawn(join(installed, info.executable), [], {
      cwd: installed,
      ...(ownerFile ? { env: { ...process.env, TEMP: temporaryAlias, TMP: temporaryAlias } } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    childClosed = once(child, 'close')
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (bytes) => {
        output = (output + bytes).slice(-20000)
      })
    const started = performance.now()
    let lastProgress = started
    let lastReport = started
    let phase = ''
    let lastPercent = -1
    let timeoutReason
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      if (!line.startsWith(ProbeProgressPrefix)) return
      const progress = JSON.parse(line.slice(ProbeProgressPrefix.length))
      const nextPhase = [progress.phase, progress.step].filter(Boolean).join('/')
      const changedPhase = nextPhase !== phase
      if (!changedPhase && progress.percent <= lastPercent) return
      lastProgress = performance.now()
      phase = nextPhase
      lastPercent = progress.percent
      if (changedPhase || lastProgress - lastReport >= 10_000 || lastPercent === 100) {
        lastReport = lastProgress
        console.info(`Windows archive probe: ${phase} ${lastPercent}%`)
      }
    })
    const timer = setInterval(() => {
      timeoutReason = windowsUpdateProbeTimeout(started, lastProgress, performance.now())
      if (timeoutReason) {
        clearInterval(timer)
        child.kill()
      }
    }, 1000)
    const [code] = await childClosed.finally(() => {
      clearInterval(timer)
      lines.close()
    })
    output += await readFile(startupLog, 'utf8').catch((error) => `Startup log: ${error.message}`)
    assert.equal(
      code,
      0,
      timeoutReason
        ? `Windows archive probe reached its ${timeoutReason} timeout at ${phase || 'startup'} (${lastPercent}%).\n${output}`
        : output
    )
    if (ownerFile) {
      const task = JSON.parse(await readFile(join(profile, 'windows-update-owner.json'), 'utf8'))
      assert.match(task.jobId, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu)
      assert.equal(task.appDir, installed)
      assert.equal(task.userDataDir, profile)
      const receipt = join(profile, `windows-update-result-${task.jobId}.json`)
      const deadline = Date.now() + 90_000
      let result
      while (Date.now() < deadline) {
        try {
          result = JSON.parse(await readFile(receipt, 'utf8'))
          break
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
        await delay(300)
      }
      assert.equal(result?.success, true, JSON.stringify(result) + output)
      assert.equal(result.jobId, task.jobId)
      assert.equal(result.workerExited, true)
      assert.equal(result.cancelled, false)
      assert.equal(result.version, info.version)
      assert.equal(
        await readFile(join(installed, 'data', 'history.json'), 'utf8'),
        'keep installed data'
      )
    } else {
      const deadline = Date.now() + 90_000
      let result
      let receipt
      while (Date.now() < deadline) {
        try {
          // 本次空 profile 只准有一个任务；固定其登记身份，不再读取已退役的单槽结果。
          const names = await readdir(receiptDirectory)
          if (names.length === 0) {
            await delay(300)
            continue
          }
          assert.equal(names.length, 1, `Expected one update job: ${JSON.stringify(names)}`)
          assert.match(names[0], /^velaros-update-helper-[\w-]+\.json$/u)
          const currentReceipt = join(receiptDirectory, names[0])
          receipt ??= currentReceipt
          assert.equal(currentReceipt, receipt)
          result = JSON.parse(await readFile(receipt, 'utf8'))
          assert.equal(result.schema, 1)
          assert.equal('velaros-update-helper-' + result.jobId, basename(result.helperDirectory))
          assert.equal(names[0], basename(result.helperDirectory) + '.json')
          assert.equal(dirname(result.helperDirectory), resolve(tmpdir()))
          assert.match(result.jobId, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu)
          assert.equal(dirname(result.workRoot), root)
          assert.match(basename(result.workRoot), /^\.velaros-update-[\w-]+$/u)
          if (result.workerExited === true) break
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
        await delay(300)
      }
      assert.equal(result?.workerExited, true, JSON.stringify(result) + output)
      const job = JSON.parse(await readFile(join(result.helperDirectory, 'job.json'), 'utf8'))
      assert.equal(job.appId, info.appId)
      assert.equal(job.appDir, installed)
      assert.equal(job.pid, child.pid)
      assert.equal(job.workRoot, result.workRoot)
      assert.equal(job.version, info.version)
      assert.equal(result.error, '', JSON.stringify(result))
      assert.equal(result.success, true)
      assert.equal(result.version, info.version)
      completedUpdate = { ...result, receipt }
    }
    assert.equal(
      await hash(join(installed, info.executable)),
      await hash(join(unpackedPath, info.executable))
    )
    assert.equal(
      await hash(join(installed, 'resources/app.asar')),
      await hash(join(unpackedPath, 'resources/app.asar'))
    )
    assert.equal(
      await readFile(join(profile, 'conversations.json'), 'utf8'),
      'keep my conversation'
    )
    assert.equal(
      await readFile(join(installed, 'Uninstall fixture.exe'), 'utf8'),
      'keep uninstaller'
    )
    assert.equal(await readFile(join(installed, 'user-note.txt'), 'utf8'), 'keep extra file')
    assert.ok(requests.includes('/latest.yml'))
    assert.ok(requests.includes(`/${zipName}`))
    assert.ok(!requests.some((name) => name.endsWith('.exe')))
    console.log(
      JSON.stringify({
        product: info.appId,
        version: info.version,
        zipDownload: true,
        executableReplaced: true,
        resourcesReplaced: true,
        profilePreserved: true,
        ...(ownerFile ? { installationDataPreserved: true } : {}),
        setupRequests: 0,
        installOnQuit,
      })
    )
  } catch (error) {
    console.error(output)
    throw error
  } finally {
    if (child && child.exitCode === null) child.kill()
    if (childClosed)
      await childClosed.catch((error) =>
        console.error(`Update probe process failed: ${error.message}`)
      )
    server.closeAllConnections()
    server.close()
    if (completedUpdate) {
      await rm(completedUpdate.workRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 500,
      })
      await rm(completedUpdate.helperDirectory, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 500,
      })
      await rm(completedUpdate.receipt)
    }
    if (ownerFile || !child || completedUpdate)
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
    else console.error(`Update probe retained pending or failed job at ${root}`)
  }
}
