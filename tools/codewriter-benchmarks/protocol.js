'use strict'
// The same current artifact contracts used by the on-device workflow.
const protocol=require('../vera-harness/source-loader').loadVera('benchmarks/BenchmarkProtocol')
function requireSchema(value,schema){
  if(value?.schema!==schema)throw Error(`Unsupported benchmark format ${value?.schema}; expected ${schema}`)
}
function requireSuite(suite){
  requireSchema(suite,protocol.BENCHMARK_SUITE_SCHEMA)
  if('version' in suite)throw Error('Unsupported suite version field; only the current suite shape is supported')
}
function requireCheckpoint(cp){
  requireSchema(cp,protocol.BENCHMARK_CHECKPOINT_SCHEMA)
  if(Object.keys(cp).sort().join(',')!=='id,input,prompt,resolved,responses,schema'||typeof cp.id!=='string'||typeof cp.prompt!=='string'||!cp.input||cp.input.prompt!==cp.prompt||typeof cp.input.entry!=='string'||!Array.isArray(cp.responses))throw Error('Invalid planning checkpoint shape')
  if(cp.resolved!==null&&(typeof cp.resolved!=='object'||Array.isArray(cp.resolved)||cp.input.entry!=='buildScreen'||cp.responses.length))throw Error('Invalid historical resolved plan')
  if(cp.responses.some(r=>!r||Object.keys(r).sort().join(',')!=='key,role,value'||!['plan','selector','lookup','person','content'].includes(r.role)||typeof r.key!=='string'||!(['selector','lookup'].includes(r.role)?typeof r.value==='string':['plan','content'].includes(r.role)?r.value===null||typeof r.value==='string':r.value===null||typeof r.value==='string'||typeof r.value==='number'&&Number.isFinite(r.value))))throw Error('Invalid frozen planning response')
}
module.exports={...protocol,requireSchema,requireSuite,requireCheckpoint}
