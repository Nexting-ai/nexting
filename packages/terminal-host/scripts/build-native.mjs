import {mkdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const platform=process.platform==='darwin'?'macos':process.platform;
if(platform!=='macos'&&platform!=='linux')throw Error('macOS or Linux build host required');
mkdirSync(`native/${platform}/bin`,{recursive:true});
for(const name of ['proc-session','launch-barrier']) {
 const source=name==='launch-barrier'?'unix':platform;
 const result=spawnSync(platform==='macos'?'clang':'cc',['-Wall','-Wextra','-Werror','-O2',`native/${source}/${name}.c`,'-o',`native/${platform}/bin/${name}`,...(name==='proc-session'&&platform==='macos'?['-lbsm']:[])],{stdio:'inherit'});
 if(result.status!==0) process.exit(result.status??1);
}
if (platform === 'linux') {
 const systemd = spawnSync('pkg-config', ['--cflags', '--libs', 'libsystemd'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']});
 if (systemd.status !== 0) throw Error('pkg-config and libsystemd development files required');
 for (const [name, flags] of [['terminal-observer', systemd.stdout.trim().split(/\s+/)], ['terminal-password', ['-lpam']]]) {
  const result = spawnSync('cc', ['-Wall', '-Wextra', '-Werror', '-O2', `native/linux/${name}.c`,
   '-o', `native/linux/bin/${name}`, ...flags], {stdio: 'inherit'});
  if (result.status !== 0) process.exit(result.status ?? 1);
 }
}
