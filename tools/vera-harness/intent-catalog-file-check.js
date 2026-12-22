// Rows from the phone's own {filesDir}/vera/intent-catalog.json (VeraCatalogFile.loadCatalogFile). A row's summary is
// what find_intent_function embeds and shows, so a row without one, or with the placeholder tools/intent-import.py
// leaves ("TODO: one line for the prompt"), is refused with its name rather than searched as noise.
'use strict'
const assert = require('node:assert/strict')
const {loadVera} = require('./source-loader')
const file = {rows: [
  {name: 'setBluetooth', target: 'com.huawei.hmos.settings/phone_settings/DefaultIntentBackgroundUiAbility/SetSettingSwitch',
    mode: 'background', summary: 'turns Bluetooth on or off', fixed: {itemName: 'bluetooth'},
    params: [{name: 'on', platformName: 'switchFlag', kind: 'string', values: ['0', '1']}]},
  {name: 'imported', target: 'a/b/C/D', mode: 'background', summary: 'TODO: one line for the prompt'},
  {name: 'blank', target: 'a/b/C/E', mode: 'background', summary: '  '},
  {name: 'missing', target: 'a/b/C/F', mode: 'foreground'}
]}
globalThis.__veraModules = Object.assign(globalThis.__veraModules || {}, {'@kit.CoreFileKit': {fileIo: {
  statSync: () => ({size: 1}),
  readTextSync: () => JSON.stringify(file)
}}})
const catalog = loadVera('VeraIntentCatalog')
const before = catalog.INTENT_CATALOG.length
const load = loadVera('VeraCatalogFile').loadCatalogFile('/files')
assert.equal(load.added, 1)
assert.equal(load.rejected, 3)
assert.deepEqual(load.problems, ['imported', 'blank', 'missing'].map(n => n + ': summary must say in plain words what the intent does'))
assert.equal(catalog.INTENT_CATALOG.length, before + 1)
assert.equal(catalog.INTENT_CATALOG[before].summary, 'turns Bluetooth on or off')
console.log('intent-catalog-file-check: ok')
