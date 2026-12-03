'use strict'
const {fs,path,assert,lock,save,read,sha,loadSuite}=require('./lib')
const os=require('node:os'),{spawnSync}=require('node:child_process')
const protocol=require('./protocol')
async function main(){
  globalThis.fetch=()=>{throw Error('Network forbidden')}
  assert(fs.existsSync(path.join(__dirname,'suite/manifest.json')),'The current suite must be present')
  assert.equal(fs.existsSync(path.join(__dirname,'suites')),false,'No parallel deprecated suites')
  assert.equal(fs.existsSync(path.join(__dirname,'upgrade-suite.js')),false,'No migration tooling')
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'benchmark-protocol-'))
  try{
    const tasks=path.join(root,'tasks.json'),suite=path.join(root,'arbitrary-capture-label')
    save(tasks,[require('./fixture').programTask()])
    const result=spawnSync(process.execPath,[path.join(__dirname,'capture.js'),'--requests',tasks,'--out',suite],{encoding:'utf8'})
    assert.equal(result.status,0,result.stdout+result.stderr)
    const file=path.join(suite,'manifest.json'),manifest=read(file)
    assert.equal('version' in manifest,false)
    for(const schema of ['BENCHMARK_SUITE_SCHEMA','BENCHMARK_CHECKPOINT_SCHEMA','BENCHMARK_LOCK_SCHEMA','BENCHMARK_RUN_SCHEMA'])assert.doesNotMatch(protocol[schema], /-v\d+$/)
    const loaded=loadSuite(file)
    assert.equal(loaded.workflowLock.schema,protocol.BENCHMARK_LOCK_SCHEMA)
    const cpFile=path.join(suite,manifest.cases[0].directory,'checkpoint.json'),cp=read(cpFile)
    assert.equal(cp.schema,protocol.BENCHMARK_CHECKPOINT_SCHEMA)
    assert.deepEqual(fs.readdirSync(path.dirname(cpFile)).sort(),['checkpoint.json','request.txt'],'No capture diagnostics in the suite')
    await require('./check-suite').check(cp)
    save(file,{...manifest,version:1});assert.throws(()=>loadSuite(file),/Unsupported suite version/);save(file,manifest)
    const bad={...cp,schema:'unknown-checkpoint'};save(cpFile,bad)
    const tampered={...manifest,cases:manifest.cases.map(row=>({...row,checkpointSha256:sha(fs.readFileSync(cpFile))}))}
    save(file,tampered);assert.throws(()=>loadSuite(file),/Unsupported benchmark format/)
    save(cpFile,cp);save(file,manifest)
    const runner=fs.readFileSync(path.join(__dirname,'run.js'),'utf8'),device=fs.readFileSync(path.join(__dirname,'device.js'),'utf8')
    assert.match(runner,/loadSuite\(suiteFile\)/);assert.match(device,/loadSuite\(file\)/)
    assert(lock().engineFiles.some(f=>f.path==='protocol.js'))
    console.log('PASS single benchmark protocol, capture/runner/device synchronization, incompatible artifact rejection before IO and arbitrary capture labels; no inference')
  }finally{fs.rmSync(root,{recursive:true,force:true})}
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={main}
