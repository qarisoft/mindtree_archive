// Finds packs under packs/, publishes them as GitHub releases and announces
// them in app.json.
//
//   node publish.mjs                    dry run: show what would happen
//   node publish.mjs --yes              upload, update app.json, commit, push
//     --notes "what changed"            notes for the versions added by this run
//     --app                             also publish packs/app/IsnadTree-Setup-X.Y.Z.exe
//
// Data packs are found as packs/<dataset>/<dataset>-vN.mtpack (plus
// <dataset>-vN-1-vN.mtpack from v2 on). Their app.json entry is read from the
// pack header, so no keys are needed. A published file is never replaced.
// Needs `gh` (logged in) and `git`.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { dirname, join } from 'node:path'
import { Transform, pipeline } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const REPO = 'qarisoft/mindtree_archive'
const root = dirname(fileURLToPath(import.meta.url))
const catalogPath = join(root, 'app.json')
const packsDir = join(root, 'packs')

const { values: options } = parseArgs({
  options: { yes: { type: 'boolean' }, app: { type: 'boolean' }, notes: { type: 'string', default: '' } },
})

const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const urlOf = (tag, name) => `https://github.com/${REPO}/releases/download/${tag}/${name}`

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** The JSON header of a .mtpack: "MTPK", format byte, u32 LE length, header. */
function packHeader(path) {
  const fd = openSync(path, 'r')
  try {
    const prefix = Buffer.alloc(9)
    readSync(fd, prefix, 0, 9, 0)
    if (prefix.toString('latin1', 0, 4) !== 'MTPK' || prefix[4] !== 1) throw new Error(`${path} is not a data pack`)
    const header = Buffer.alloc(prefix.readUInt32LE(5))
    readSync(fd, header, 0, header.length, 9)
    return JSON.parse(header.toString('utf8'))
  } finally {
    closeSync(fd)
  }
}

async function localFile(tag, path, name) {
  return { path, name, url: urlOf(tag, name), sizeBytes: statSync(path).size, sha256: await sha256(path) }
}

const fileEntry = ({ url, sizeBytes, sha256 }) => ({ url, sizeBytes, sha256 })

/** One data set version found on disk: its release and its catalog entry. */
async function dataVersion(dataset, version) {
  const tag = `${dataset}-v${version}`
  const files = []
  const entry = {}
  const kinds = [['migration', `${dataset}-v${version - 1}-v${version}.mtpack`], ['snapshot', `${tag}.mtpack`]]
  let header
  for (const [kind, name] of version > 1 ? kinds : kinds.slice(1)) {
    const path = join(packsDir, dataset, name)
    if (!existsSync(path)) throw new Error(`${dataset} v${version}: ${name} is missing`)
    header = packHeader(path)
    const from = kind === 'snapshot' ? 0 : version - 1
    if (header.dataset !== dataset || header.kind !== kind || header.from !== from || header.to !== version) {
      throw new Error(`${name}: header says ${header.dataset} ${header.kind} ${header.from} -> ${header.to}`)
    }
    const file = await localFile(tag, path, name)
    files.push(file)
    entry[kind] = fileEntry(file)
  }
  return {
    dataset,
    version,
    tag,
    title: `${dataset} data v${version}`,
    files,
    entry: {
      version,
      schemaVersion: header.schemaVersion,
      minAppVersion: header.minAppVersion,
      date: header.created.slice(0, 10),
      notes: options.notes,
      ...entry,
    },
  }
}

async function findDataVersions() {
  const found = []
  for (const dir of readdirSync(packsDir, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name === 'app') continue
    const pattern = new RegExp(`^${dir.name}(?:-v\\d+)?-v(\\d+)\\.mtpack$`)
    const versions = new Set()
    for (const name of readdirSync(join(packsDir, dir.name))) {
      const match = pattern.exec(name)
      if (match) versions.add(Number(match[1]))
    }
    for (const version of [...versions].sort((a, b) => a - b)) found.push(await dataVersion(dir.name, version))
  }
  return found
}

/** Adds a data version to the catalog, or checks that the listed one matches the files. */
function announceData(catalog, item, changes) {
  const set = ((catalog.datasets ??= {})[item.dataset] ??= { versions: [] })
  const listed = set.versions.find((v) => v.version === item.version)
  if (!listed) {
    set.versions.push(item.entry)
    set.versions.sort((a, b) => a.version - b.version)
    changes.push(`${item.dataset} v${item.version}`)
    return
  }
  for (const kind of ['snapshot', 'migration']) {
    const want = item.entry[kind]
    const have = listed[kind]
    if (!want && !have) continue
    if (!want || !have || ['url', 'sizeBytes', 'sha256'].some((key) => want[key] !== have[key])) {
      throw new Error(`${item.tag}: app.json "${kind}" does not match the local pack`)
    }
  }
}

/** Installers are only picked up with --app: an entry with no downloadUrl may be on purpose. */
async function findInstallers(catalog) {
  const dir = join(packsDir, 'app')
  if (!options.app || !existsSync(dir)) return []
  const found = []
  for (const name of readdirSync(dir)) {
    const version = /^IsnadTree-Setup-(\d+\.\d+\.\d+)\.exe$/.exec(name)?.[1]
    if (!version) continue
    const tag = `app-v${version}`
    const file = await localFile(tag, join(dir, name), name)
    const listed = catalog.app.releases.find((r) => r.version === version)
    // A release hosted elsewhere is left alone.
    if (listed?.downloadUrl && listed.downloadUrl !== file.url) continue
    found.push({ version, tag, title: `MindTree ${version}`, files: [file] })
  }
  return found
}

function announceApp(catalog, item, changes) {
  const url = item.files[0].url
  let listed = catalog.app.releases.find((r) => r.version === item.version)
  if (listed?.downloadUrl === url) return
  if (!listed) {
    listed = { version: item.version, date: new Date().toISOString().slice(0, 10), notes: options.notes, downloadUrl: '' }
    catalog.app.releases.push(listed)
  }
  listed.downloadUrl = url
  changes.push(`app ${item.version}`)
}

function findRelease(tag) {
  try {
    return JSON.parse(run('gh', ['release', 'view', tag, '--repo', REPO, '--json', 'isDraft,assets']))
  } catch (error) {
    if (String(error.stderr).includes('release not found')) return null
    throw error
  }
}

/** What GitHub still needs for one release. Refuses an asset that differs from the local file. */
function releasePlan(item) {
  const release = findRelease(item.tag)
  const upload = item.files.filter((file) => {
    const asset = release?.assets.find((a) => a.name === file.name)
    if (!asset) return true
    // An interrupted upload leaves a "starter" asset; gh refuses to overwrite it, which is reported.
    if (asset.size !== file.sizeBytes || (asset.digest && asset.digest !== `sha256:${file.sha256}`)) {
      throw new Error(`${item.tag}: the published ${file.name} differs from the local file; publish a new version`)
    }
    return false
  })
  return { item, create: !release, upload, publish: Boolean(release?.isDraft) }
}

const MB = 1024 * 1024
const size = (bytes) => `${(bytes / MB).toFixed(1)} MB`
const duration = (seconds) => {
  const s = Math.round(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Prints sent/remaining size and speed for one file, and what is left of the whole run. */
function progressPrinter(name, total, totals) {
  const samples = [{ time: Date.now(), sent: 0 }]
  let sent = 0
  const print = () => {
    const now = Date.now()
    samples.push({ time: now, sent })
    // Speed over the last 5 seconds, so it follows the line instead of the average.
    while (samples.length > 2 && now - samples[1].time >= 5000) samples.shift()
    const speed = ((sent - samples[0].sent) * 1000) / Math.max(now - samples[0].time, 1)
    const line = [
      `  ${((sent / total) * 100 || 0).toFixed(1)}%`,
      `${size(sent)} sent`,
      `${size(total - sent)} left`,
      `${(speed / MB).toFixed(2)} MB/s`,
      `ETA ${speed ? duration((total - sent) / speed) : '--:--'}`,
      `all files left ${size(totals.remaining - sent)}`,
    ].join(' | ')
    // A terminal gets one line rewritten in place; a log file gets a line per tick.
    process.stdout.write(process.stdout.isTTY ? `\r\x1b[2K${line.slice(0, process.stdout.columns - 1)}` : `${line}\n`)
  }
  console.log(`  ${name} (${size(total)})`)
  const timer = setInterval(print, process.stdout.isTTY ? 500 : 10000)
  return {
    add: (bytes) => (sent += bytes),
    stop: () => {
      clearInterval(timer)
      if (process.stdout.isTTY) process.stdout.write('\r\x1b[2K')
    },
  }
}

/** Streams one file to a release (`gh release upload` reports no progress). */
async function uploadAsset(releaseId, token, file, totals) {
  const progress = progressPrinter(file.name, file.sizeBytes, totals)
  const started = Date.now()
  try {
    await new Promise((resolve, reject) => {
      const url = `https://uploads.github.com/repos/${REPO}/releases/${releaseId}/assets?name=${encodeURIComponent(file.name)}`
      const upload = request(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/octet-stream',
          'content-length': file.sizeBytes,
          'user-agent': 'publish.mjs',
        },
      })
      upload.on('error', reject)
      upload.on('response', (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => (body += chunk))
        response.on('error', reject)
        response.on('end', () => {
          if (response.statusCode === 201) resolve()
          else reject(new Error(`${file.name}: upload failed, HTTP ${response.statusCode} ${body}`))
        })
      })
      const count = new Transform({
        transform(chunk, _encoding, done) {
          progress.add(chunk.length)
          done(null, chunk)
        },
      })
      pipeline(createReadStream(file.path), count, upload, (error) => error && reject(error))
    })
  } finally {
    progress.stop()
  }
  totals.remaining -= file.sizeBytes
  const seconds = Math.max((Date.now() - started) / 1000, 0.001)
  console.log(`  done in ${duration(seconds)} (${(file.sizeBytes / MB / seconds).toFixed(2)} MB/s)`)
}

async function publishRelease({ item, create, upload, publish }, totals) {
  const hashes = item.files.map((f) => `${f.name} sha256 ${f.sha256}`).join('\n')
  const show = (args) => execFileSync('gh', [...args, '--repo', REPO], { cwd: root, stdio: 'inherit' })
  if (create) {
    // Created as a draft, so a half-finished upload is never public.
    const notes = [options.notes, hashes].filter(Boolean).join('\n\n')
    show(['release', 'create', item.tag, '--draft', '--title', item.title, '--notes', notes])
  }
  if (upload.length) {
    const { databaseId } = JSON.parse(run('gh', ['release', 'view', item.tag, '--repo', REPO, '--json', 'databaseId']))
    const token = run('gh', ['auth', 'token']).trim()
    console.log(`${item.tag}: uploading`)
    for (const file of upload) await uploadAsset(databaseId, token, file, totals)
  }
  if (create || publish) show(['release', 'edit', item.tag, '--draft=false'])
}

async function checkUrl(file) {
  const response = await fetch(file.url, { method: 'HEAD' })
  const length = Number(response.headers.get('content-length'))
  if (!response.ok || length !== file.sizeBytes) {
    throw new Error(`${file.url}: HTTP ${response.status}, ${length} bytes (expected ${file.sizeBytes})`)
  }
}

async function main() {
  const original = readFileSync(catalogPath, 'utf8')
  const catalog = JSON.parse(original)
  const data = await findDataVersions()
  const apps = await findInstallers(catalog)

  const changes = []
  for (const item of data) announceData(catalog, item, changes)
  for (const item of apps) announceApp(catalog, item, changes)

  const items = [...data, ...apps]
  const plans = items.map(releasePlan).filter((p) => p.create || p.upload.length || p.publish)
  for (const { item, create, upload, publish } of plans) {
    const steps = [create && 'create release', upload.length && `upload ${upload.map((f) => f.name).join(', ')}`, publish && 'publish draft']
    console.log(`${item.tag}: ${steps.filter(Boolean).join('; ')}`)
  }
  console.log(changes.length ? `app.json: add ${changes.join(', ')}` : 'app.json: nothing to add')
  const unpushed = run('git', ['log', '--oneline', '@{upstream}..HEAD']).trim()
  const dirty = run('git', ['status', '--porcelain', '--', 'app.json']).trim()
  if (unpushed) console.log(`unpushed commits:\n${unpushed}`)
  if (!plans.length && !changes.length && !unpushed && !dirty) return console.log('Everything is published.')
  if (!options.yes) return console.log('Dry run. Run again with --yes to do it.')

  const totals = { remaining: plans.flatMap((p) => p.upload).reduce((sum, f) => sum + f.sizeBytes, 0) }
  for (const plan of plans) await publishRelease(plan, totals)
  // Installs read app.json as soon as it is pushed: every URL must answer first.
  for (const file of items.flatMap((item) => item.files)) await checkUrl(file)

  if (changes.length) {
    catalog.last_update = new Date().toISOString()
    writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`)
  }
  if (run('git', ['status', '--porcelain', '--', 'app.json']).trim()) {
    const message = changes.length ? `Catalog: ${changes.join(', ')}` : 'Catalog: update app.json'
    run('git', ['commit', '-m', message, '--', 'app.json'])
  }
  execFileSync('git', ['push'], { cwd: root, stdio: 'inherit' })
  console.log('Done.')
}

main().catch((error) => {
  console.error(`[publish] ${error.stderr || error.message}`)
  process.exitCode = 1
})
