const { contextBridge, ipcRenderer } = require('electron')
if (process.isMainFrame && location.href === 'https://workspace.invalid/') {
  const call = (name, data) => ipcRenderer.invoke('community:request',name,data)
  function on(name, handler) {
    const listener = (_event,data) => handler(data)
    ipcRenderer.on(name,listener)
    return () => ipcRenderer.removeListener(name,listener)
  }
  contextBridge.exposeInMainWorld('community',{
    info: () => call('info'), configure: engines => call('configure',engines),
    invite: engines => call('invite',engines), phones: () => call('phones'), revoke: id => call('revoke',id),
    cancelInvite: id => call('invite.cancel',id), phoneAddress: value => call('phone.address',value),
    folder: () => call('folder'), speech: base => call('speech',base),
    localProbe: lang=>call('local.probe',lang), localStart: lang=>call('local.start',lang),
    localFinish: ()=>call('local.finish'), localCancel: ()=>call('local.cancel'),
    onDictation: handler => on('community:dictation',handler),
    onStatus: handler => on('community:status',handler)
  })
  contextBridge.exposeInMainWorld('nexting',{
    platform: process.platform,
    invoke: (command,args) => call('native',{ command,args }),
    listen: (event,handler) => {
      if (event === 'workspace-terminal') return on('community:terminal',handler)
      return () => {}
    }
  })
}
