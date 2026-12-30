import {createXiaojingDesk} from '../src/xiaojing-desk.mjs'
import {createAgentToolbox} from '../src/agent-toolbox.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'xj-check-'))
const desk=createXiaojingDesk({dataDir})
console.log(desk.deskRoot)
const make=()=>createAgentToolbox({desk,configStore:{dataDir,load:()=>({})}})
const box=make()
const prompt=opts=>box.buildToolboxPromptSection(opts)
assert(!prompt({scope:'qq_group',isGroup:true}).includes('make_work'))
assert(!prompt({scope:'autonomous',cfg:{autonomous:{autoBrowseOnWake:false}}}).includes('reach_public'))
assert(prompt({scope:'direct'}).includes('knowledge_graph'))
async function call(name,args){
 let row,i=0
 await make().runToolLoop({scope:'autonomous',maxSteps:2,llmChat:async()=>({text:i++?'完成':'[[TOOL:'+JSON.stringify({name,args})+']]'}),onToolResult:r=>row=r})
 if(!row?.ok){ console.log(name,row?.error||row?.result||'no result');process.exitCode=1;return {} }
 console.log(name,row.result?.path||Object.keys(row.result))
 return row.result
}
const items=['雨后的窗边','留下一点水光','等一束光进来']
await call('make_work',{kind:'drawing',items})
await call('make_work',{kind:'film',items})
for(const mode of ['nuwa','distilly']){
 const arg={topic:'观察光影',mode}
 await call('study_method',arg)
 await call('study_method',{...arg,evidence:['测试材料：窗边观察'],method:'固定机位',counterexample:'光源移动',judgment:'比较多个时刻'})
}
for(const [subject,object] of [['雨','水滴'],['水滴','折射']])await call('knowledge_graph',{query:subject,subject,object,relation:'相关',source:'样例'})
const g=await call('knowledge_graph',{query:'雨'})
if(g.related?.length!==2)process.exitCode=1
if(process.argv.includes('--online'))await call('reach_public',{channel:'v2ex'})
