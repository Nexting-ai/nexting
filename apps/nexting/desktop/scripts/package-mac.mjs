import { execFileSync } from 'node:child_process'
import { access,chmod,copyFile,cp,lstat,mkdir,mkdtemp,readFile,readdir,rename,rm,writeFile } from 'node:fs/promises'
import { join,resolve,dirname } from 'node:path'
import { renderIconSet } from './icon.mjs'

if (process.platform!=='darwin') throw Error('macOS is required')
const root=resolve(import.meta.dirname,'..')
const repo=resolve(root,'../../..')
const product='Nexting Community'
const id='org.nexting.community.mac'
const version=JSON.parse(await readFile(join(root,'package.json'),'utf8')).version
const exec=(bin,args,opts={})=>execFileSync(bin,args,{cwd:root,encoding:'utf8',...opts}).trim()
const git=(...args)=>exec('/usr/bin/git',['-C',repo,...args])
const revision=git('rev-parse','HEAD')
const dirty=!!git('status','--porcelain','--untracked-files=normal')
const output=resolve(root,process.env.COMMUNITY_OUTPUT??'release')
const target=join(output,product+'.app')
const remote=resolve(process.env.COMMUNITY_REMOTE_BUILD??join(repo,'packages/remote-protocol/.build/release'))
const native=resolve(process.env.COMMUNITY_MAC_BUILD??join(repo,'apps/nexting/mac/.build/release'))
async function swiftScratch(dir) {
  for(let p=dirname(dir);p!==dirname(p);p=dirname(p)) {
    try { await access(join(p,'checkouts/webrtc-xcframework/LICENSE')); return p }
    catch(e) { if (e.code!=='ENOENT') throw e }
  }
  throw new Error('Missing WebRTC package notices beside the Swift build')
}
const scratch=resolve(process.env.COMMUNITY_REMOTE_SCRATCH??await swiftScratch(remote))
const electron=join(root,'node_modules/electron/dist')
const notices=join(repo,'docs/licenses')
for(const f of [join(native,'CommunityMac'),join(remote,'NextingRealtime'),join(remote,'LiveKitWebRTC.framework'),
  join(root,'dist/renderer/index.html'),join(repo,'apps/web/dist/assets/app.js'),join(electron,'Electron.app')]) await access(f)
try { await lstat(target); throw Error('Use a new COMMUNITY_OUTPUT folder. Existing apps will not be replaced.') }
catch(e) { if(e.code!=='ENOENT') throw e }
await mkdir(output,{recursive:true})
const temp=await mkdtemp(join(output,'.community-build-'))
const bundle=join(temp,product+'.app')
const contents=join(bundle,'Contents')
const resources=join(contents,'Resources')
const app=join(resources,'app')
const fw=join(contents,'Frameworks')
const helpers=join(contents,'Helpers')
const runtime=join(resources,'runtime')
const licenses=join(resources,'Licenses')
const copy=(from,to)=>cp(from,to,{recursive:true,verbatimSymlinks:true,errorOnExist:true,force:false})
const set=(path,key,value)=>exec('/usr/bin/plutil',['-replace',key,'-string',value,path])
const sign=path=>exec('/usr/bin/codesign',['--force','--sign','-','--timestamp=none',path])
const verify=path=>exec('/usr/bin/codesign',['--verify','--strict','--deep',path])
const absent = async path=>{try{await lstat(path);return false}catch(e){if(e.code==='ENOENT')return true;throw e}}

// Use each public package's own lock. No development node_modules, working
// copies, developer settings, dependency lifecycle scripts or signing profiles.
async function materialize(src,dst,compiled=true) {
  await mkdir(dst,{recursive:true})
  const pkg=JSON.parse(await readFile(join(src,'package.json'),'utf8'))
  for (const name of ['package.json','package-lock.json']) await copyFile(join(src,name),join(dst,name))
  if (pkg.dependencies && Object.keys(pkg.dependencies).length) {
    exec(process.execPath,[process.env.npm_execpath,'ci','--ignore-scripts','--omit=dev','--no-audit','--no-fund','--prefer-offline'],
      {cwd:dst,stdio:['ignore','pipe','inherit']})
    await rm(join(dst,'node_modules/.bin'),{recursive:true,force:true})
  }
  if(compiled) await copy(join(src,'dist'),join(dst,'dist'))
}

// Vite folds the editor, Markdown and terminal dependencies into bundles.
// Keep their notices (including nested libraries and the bundled font).
async function dependencyNotices(directory,dev=false) {
  const lock=JSON.parse(await readFile(join(directory,'package-lock.json'),'utf8'))
  const sections=[]
  for(const [path,pkg] of Object.entries(lock.packages)) {
    if (!path || (pkg.dev&&!dev)) continue
    if (!path.startsWith('node_modules/') || path.split('/').includes('..')) throw Error('Unexpected lockfile location')
    const dir=join(directory,path)
    if (pkg.optional && await absent(dir)) continue
    const name=path.split('node_modules/').at(-1)
    sections.push(name+' '+pkg.version+' ('+(pkg.license??'see package')+')')
    const files=(await readdir(dir)).filter(file=>/^(license|licence|copying|notice)([.-]|$)/i.test(file))
    for(const file of files.sort()) {
      if(!(await lstat(join(dir,file))).isFile()) continue
      sections.push(await readFile(join(dir,file),'utf8'))
    }
  }
  return sections.join('\n\n')
}

try {
  await copy(join(electron,'Electron.app'),bundle)
  const info=join(contents,'Info.plist')
  await rm(join(resources,'default_app.asar'))
  await rm(join(resources,'electron.icns'))
  exec('/usr/bin/plutil',['-remove','ElectronAsarIntegrity',info])
  for(const key of ['NSBluetoothAlwaysUsageDescription','NSBluetoothPeripheralUsageDescription','NSCameraUsageDescription',
    'NSAudioCaptureUsageDescription','NSAppTransportSecurity']) {
    exec('/usr/bin/plutil',['-remove',key,info])
  }
  for(const [key,value] of Object.entries({CFBundleName:product,CFBundleDisplayName:product,
    CFBundleIdentifier:id,CFBundleExecutable:product,CFBundleShortVersionString:version,
    CFBundleVersion:version,CFBundleIconFile:'Community.icns',LSMinimumSystemVersion:'14.0',
    NSMicrophoneUsageDescription:'Use the microphone only when you start dictation.',
    NSLocalNetworkUsageDescription:'Connect to devices you pair with this workspace.',
    NextingSourceRevision:revision,NextingSourceState:dirty?'development':'clean'})) set(info,key,value)
  await rename(join(contents,'MacOS/Electron'),join(contents,'MacOS',product))
  const icons=join(temp,'Community.iconset')
  await renderIconSet(icons)
  exec('/usr/bin/iconutil',['-c','icns','-o',join(resources,'Community.icns'),icons])
  // The npm archive contains ad-hoc Mach-O signatures, not signed resource
  // envelopes for complete frameworks. Seal nested code from the inside out.
  const engine=join(fw,'Electron Framework.framework/Versions/A')
  for (const file of ['Helpers/app_shim_loader','Helpers/chrome_crashpad_handler',
    'Libraries/libvk_swiftshader.dylib','Libraries/libffmpeg.dylib']) sign(join(engine,file))
  sign(join(fw,'Squirrel.framework/Versions/A/Resources/ShipIt'))
  for (const framework of ['Mantle','ReactiveObjC','Squirrel','Electron Framework']) {
    const path=join(fw,framework+'.framework')
    sign(path)
    verify(path)
  }
  for(const tag of ['',' (GPU)',' (Renderer)',' (Plugin)']) {
    const old='Electron Helper'+tag
    const name=product+' Helper'+tag
    const dir=join(fw,name+'.app')
    await rename(join(fw,old+'.app'),dir)
    const plist=join(dir,'Contents/Info.plist')
    await rename(join(dir,'Contents/MacOS',old),join(dir,'Contents/MacOS',name))
    set(plist,'CFBundleName',name)
    set(plist,'CFBundleExecutable',name)
    set(plist,'CFBundleIdentifier',id+'.helper'+(tag?'.'+tag.slice(2,-1).toLowerCase():''))
    sign(dir)
  }
  await mkdir(licenses,{recursive:true})
  for(const [source,name] of [
    [join(repo,'LICENSE'),'MIT.txt'],[join(repo,'NOTICE.md'),'NOTICE.md'],
    [join(repo,'shared/lucide/LICENSE'),'Shared-Lucide.txt'],[join(notices,'THIRD-PARTY-LUCIDE.txt'),'Lucide.txt'],
    [join(notices,'DEPENDENCIES.md'),'Dependencies.md'],[join(electron,'LICENSE'),'Electron.txt'],
    [join(electron,'LICENSES.chromium.html'),'Chromium.html'],
    [join(scratch,'checkouts/webrtc-xcframework/LICENSE'),'LiveKit.txt'],
    [join(scratch,'artifacts/webrtc-xcframework/LiveKitWebRTC/LiveKitWebRTC.xcframework/LICENSE'),'WebRTC.txt'],
  ]) await copyFile(source,join(licenses,name))
  await materialize(root,app)
  await writeFile(join(licenses,'Desktop-and-build-tools.txt'),await dependencyNotices(root,true))
  await copy(join(root,'electron/community'),join(app,'electron/community'))
  for(const relative of ['packages/relay','packages/bridge/cc-bridge','packages/bridge/desktop-bridge']) {
    await materialize(join(repo,relative),join(runtime,relative))
    await writeFile(join(licenses,relative.split('/').at(-1)+'.txt'),await dependencyNotices(join(runtime,relative)))
  }
  await copy(join(repo,'apps/web/dist'),join(runtime,'apps/web/dist'))
  const pty=join(app,'node_modules/node-pty')
  const platform='darwin-'+process.arch
  for(const dir of await readdir(join(pty,'prebuilds'))) {
    if(dir!==platform) await rm(join(pty,'prebuilds',dir),{recursive:true})
  }
  for(const dir of ['deps','src','scripts','third_party','test','build']) {
    if(!await absent(join(pty,dir))) await rm(join(pty,dir),{recursive:true})
  }
  const prebuilt=join(pty,'prebuilds',platform)
  await chmod(join(prebuilt,'spawn-helper'),0o755)
  sign(join(prebuilt,'spawn-helper'))
  sign(join(prebuilt,'pty.node'))

  await mkdir(helpers,{recursive:true})
  const framework=join(fw,'LiveKitWebRTC.framework')
  await copy(join(remote,'LiveKitWebRTC.framework'),framework)
  sign(framework)
  for (const [from,name] of [[native,'CommunityMac'],[remote,'NextingRealtime']]) {
    const binary=join(helpers,name)
    await copyFile(join(from,name),binary)
    const paths=exec('/usr/bin/otool',['-l',binary]).split('cmd LC_RPATH').slice(1).map(s=>s.match(/path (.+?) \(offset/)?.[1]).filter(Boolean)
    const edits=paths.filter(p=>p.startsWith('/') && p!=='/usr/lib/swift').flatMap(p=>['-delete_rpath',p])
    if(name==='NextingRealtime') edits.push('-add_rpath','@executable_path/../Frameworks')
    if(edits.length) exec('/usr/bin/install_name_tool',[...edits,binary])
    sign(binary)
    verify(binary)
  }
  await writeFile(join(resources,'source.json'),JSON.stringify({revision,dirty,version,platform,license:'MIT'},null,2)+'\n')
  sign(bundle)
  verify(bundle)
  // Re-check the destination after building. Never overwrite another install.
  if (!await absent(target)) throw Error('Destination appeared during packaging')
  await rename(bundle,target)
  console.log('Built local app',target,{revision,dirty,version,platform})
} finally {
  await rm(temp,{recursive:true,force:true})
}
