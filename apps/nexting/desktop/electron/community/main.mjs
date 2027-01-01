import { app } from 'electron'
import { join,resolve } from 'node:path'
import { mkdirSync, lstatSync } from 'node:fs'
import { openCommunity,startupError } from './host.mjs'

app.setName('Nexting Community')
app.setAppUserModelId('org.nexting.community.mac')
process.umask(0o077)
const desktopRoot = resolve(import.meta.dirname,'../..')
const root = app.isPackaged ? join(process.resourcesPath,'runtime') : resolve(desktopRoot,'../../..')
const background = process.argv.includes('--community-background')
function privateFolder(dir) {
  mkdirSync(dir,{recursive:true,mode:0o700})
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)))
    throw new Error('unsafe_community_directory')
  return dir
}
function failed(error) {
  if (!background) startupError(error)
  console.error(error.code === 'EADDRINUSE' ? 'community_port_occupied' : 'community_startup_failed')
  app.exit(1)
}
try {
  const profile = privateFolder(join(app.getPath('appData'),app.isPackaged ? 'Nexting Community' : 'Nexting Community Development'))
  app.setPath('userData',profile)
  app.setPath('sessionData',privateFolder(join(profile,'Session')))
  app.setAppLogsPath(privateFolder(join(profile,'Logs')))
  if (!app.requestSingleInstanceLock()) {
    app.quit()
  } else {
    void app.whenReady().then(() => openCommunity({root,profile,desktopRoot,background})).catch(failed)
  }
} catch (error) {
  failed(error)
}
