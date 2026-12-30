import {createConfigStore} from '../src/config.mjs'
import {createBudgetLedger,createLlmEngine} from '../src/llm.mjs'
import {createXiaojingDesk} from '../src/xiaojing-desk.mjs'
import {registerLearning} from '../src/learning-tools.mjs'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
if(!process.argv.includes('--live'))process.exit(0)
const config=createConfigStore({dataDir:path.resolve('data')})
const engine=createLlmEngine(config,{newCorrelationId:()=>randomUUID(),record(){}},createBudgetLedger(config))
const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'xj-model-'))
const desk=createXiaojingDesk({dataDir})
const tools=new Map()
registerLearning((name,sig,fn)=>tools.set(name,{sig,fn}),desk,dataDir)
const reply=await engine.chat({system:'只返回一条工具调用，格式 [[TOOL:{"name":"make_work","args":{}}]]。可用 make_work('+tools.get('make_work').sig+')',messages:[{role:'user',content:'请自由选一个自然现象，用三句原创短句拍成静音短片。'}],maxTokens:800,signal:AbortSignal.timeout(60000)})
const match=reply.text.match(/\[\[TOOL:(.*)\]\]/s)
if(!match)throw Error('未生成工具请求')
const {name,args}=JSON.parse(match[1])
if(name!=='make_work'||args.kind!=='film'||args.photos)throw Error('请求不符合测试范围')
console.log(args.items)
console.log(desk.deskRoot,await tools.get(name).fn(args,{}))
