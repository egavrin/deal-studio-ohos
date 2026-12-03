'use strict'
const {assert,fs,path,repo}=require('./lib')
const {BENCHMARK_CHECKPOINT_SCHEMA}=require('./protocol')
const {loadVera}=require('../vera-harness/source-loader')
const {CodewriterBenchmarkEnvironment}=loadVera('benchmarks/BenchmarkEnvironment')
const {prepareWriterCheckpoint,resumeWriterCheckpoint,restoreWriterPreparation}=loadVera('benchmarks/PlanningCheckpoint')
const {OperationInput}=loadVera('agent/PreparedOperation')
const {OperationController}=loadVera('OperationCancellation')
async function capture(input){
  const env=new CodewriterBenchmarkEnvironment();env.language='fixture language'
  env.dependency=async role=>{if(role==='lookup')return '';throw Error('Unexpected preparation dependency '+role)}
  const cp=await prepareWriterCheckpoint('fixture',input,env)
  env.dependency=async role=>{throw Error('Live preparation: '+role)}
  await restoreWriterPreparation(JSON.parse(JSON.stringify(cp)),env,new OperationController())
  assert(!('frontier' in cp));assert(!('state' in cp))
  return cp
}
async function main(){
  globalThis.fetch=()=>{throw Error('Network forbidden')}
  const {programTask,screenTask,screenDependency,counterSection}=require('./fixture')
  const cp=await capture(programTask().operation)
  assert.equal(cp.schema,BENCHMARK_CHECKPOINT_SCHEMA)
  assert.deepEqual(cp.responses,[])
  const env=new CodewriterBenchmarkEnvironment()
  for(const schema of ['codewriter-benchmarks-checkpoint','codewriter-prepared-checkpoint-v1'])await assert.rejects(resumeWriterCheckpoint({...cp,schema},env),/Unsupported/)
  const input=Object.assign(new OperationInput(),{entry:'buildScreen',prompt:screenTask().prompt})
  env.language='fixture language';env.dependency=async(role,request)=>screenDependency(role,request).value
  const frozen=await prepareWriterCheckpoint('screen',input,env)
  assert(frozen.responses.some(r=>r.role==='plan'))
  assert(frozen.responses.some(r=>r.role==='selector'))
  assert(frozen.responses.every(r=>Object.keys(r).sort().join(',')==='key,role,value'))
  assert(!('frontier' in frozen));assert(!('state' in frozen))
  const before=JSON.stringify(frozen)
  env.dependency=async()=>{throw Error('Live planning is forbidden')}
  await restoreWriterPreparation(JSON.parse(before),env,new OperationController())
  await restoreWriterPreparation(JSON.parse(before),env,new OperationController())
  assert.equal(JSON.stringify(frozen),before)
  const missing={...frozen,responses:frozen.responses.slice(1)}
  await assert.rejects(restoreWriterPreparation(missing,env,new OperationController()),/Frozen planning response differs/)
  const mismatch={...frozen,input:{...frozen.input,prompt:'different request'}}
  await assert.rejects(restoreWriterPreparation(mismatch,env,new OperationController()),/checkpoint identity differs/)
  const malformed=JSON.parse(before)
  delete malformed.responses.find(r=>r.role==='selector').value
  await assert.rejects(restoreWriterPreparation(malformed,env,new OperationController()),/Invalid frozen planning response/)
  const extra={...frozen,responses:frozen.responses.concat(frozen.responses[0])}
  await assert.rejects(restoreWriterPreparation(extra,env,new OperationController()),/Unused frozen planning responses/)
  console.log('PASS frozen planner/Jev response capture and offline replay, missing/extra decision rejection, no persisted code request frontier')
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
module.exports={capture}
