import {registerLearning} from '../src/learning-tools.mjs'
import {strict as assert} from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'xj-history-'))
const file=path.join(dir,'learning-links.json')
const initial={subject:'展馆',relation:'位置',object:'一楼',source:'旧公告',date:'2025-01-01T00:00:00Z',inferred:false}
try{
  fs.writeFileSync(file,JSON.stringify([initial]))
  const graph=async args=>{
    let call
    registerLearning((name,sig,fn)=>{if(name==='knowledge_graph')call=fn},{deskRoot:dir},dir)
    return call({query:'展馆',...args},{})
  }
  const old=(await graph({})).related[0]
  assert.equal(old.object,'一楼')
  const change={subject:'展馆',relation:'位置',object:'二楼',source:'新公告',supersedes:old.id,reason:'搬迁'}
  await assert.rejects(graph(change),/推测/)
  change.inferred=false
  await assert.rejects(graph({...change,subject:'另一展馆'}),/主体/)
  await assert.rejects(graph({...change,reason:''}),/非空/)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),[initial])
  const saved=await graph(change)
  const current=await graph({history:true})
  assert.deepEqual(current.related.map(r=>r.object),['二楼'])
  assert.equal(current.history[0].replacedBy,saved.savedId)
  assert.equal(current.related[0].reason,'搬迁')
  const past=await graph({asOf:'2025-02-01T00:00:00Z',history:true})
  assert.equal(past.related[0].object,'一楼')
  assert(!past.related[0].replacedBy)
  assert.deepEqual(past.history,[])
  assert.equal((await graph({asOf:'2024-01-01'})).related.length,0)
  assert.equal((await graph({query:'不存在'})).related.length,0)
  await assert.rejects(graph(change),/核对/)
  assert.equal((await graph({...change,supersedes:undefined})).savedId,saved.savedId)
  assert.equal(JSON.parse(fs.readFileSync(file)).length,2)
  console.log('PASS learning-history')
} finally {fs.rmSync(dir,{recursive:true,force:true})}
