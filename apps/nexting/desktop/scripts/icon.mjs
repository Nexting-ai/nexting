import png from 'pngjs'
import { mkdir,writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Scalable app mark. Use the same strokes as the workspace title bar.
const lines = [[6,20,6,8],[6,8,14,20],[14,20,22,8],[22,8,22,20],[14,6,14,12]]
function inside(x,y) {
  return lines.some(([a,b,c,d])=>{
    const u=c-a,v=d-b
    const t=Math.max(0, Math.min(1, ((x-a)*u+(y-b)*v)/(u*u+v*v)))
    return (x-a-u*t)**2 + (y-b-v*t)**2 < 1.55**2
  })
}
function draw(size) {
  const picture=new png.PNG({width:size,height:size})
  const samples = size < 128 ? 6 : 2
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    let opacity=0,ink=0
    for (let i=0;i<samples;i++) for(let j=0;j<samples;j++) {
      const px=((x+(i+.5)/samples)/size-.5)*34
      const py=((y+(j+.5)/samples)/size-.5)*34
      if ((px/14)**4+(py/14)**4>1) continue
      opacity++
      if (inside(px+14,py+14)) ink++
    }
    const t=(x*.28+y*.72)/size
    const offset=(y*size+x)*4
    if (opacity) {
      const accent = [83-53*t,132-63*t,255-62*t]
      for(let c=0;c<3;c++) picture.data[offset+c]=Math.round(accent[c]+(255-accent[c])*ink/opacity)
      picture.data[offset+3]=Math.round(255*opacity/samples**2)
    }
  }
  return png.PNG.sync.write(picture)
}
export async function renderIconSet(target) {
  await mkdir(target,{recursive:true})
  for (const n of [16,32,128,256,512]) for (const scale of [1,2]) {
    const file='icon_'+n+'x'+n+(scale===1?'':'@2x')+'.png'
    await writeFile(join(target,file),draw(n*scale))
  }
}
