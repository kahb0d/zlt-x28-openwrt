// SPDX-License-Identifier: GPL-2.0-only
// The Temperature block of x28-thermal (an include of Status > Overview) against stubs of LuCI's E(), fs and String.format:
// the sensors are found by name whatever their zone numbers, a missing or unreadable sensor shows "?", and the warm and hot colours.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const script = fs.readFileSync(path.join(__dirname, '../package/x28-thermal/htdocs/luci-static/resources/view/status/include/27_temperature.js'), 'utf8');

const E = (tag, attrs, children) => { const n = { tag, attrs: attrs || {}, children: [].concat(children == null ? [] : children) }; n.appendChild = c => n.children.push(c); return n; };
const text = n => typeof n == 'string' ? n : n.children.map(text).join('');
// LuCI adds String.prototype.format; the view's strings live in the vm's realm, so it is added there
const fmt = 'String.prototype.format = function() { var a = arguments, i = 0; return this.replace(/%d|%s|%\\.1f/g, function(m) { return m == "%.1f" ? Number(a[i++]).toFixed(1) : a[i++]; }); };';
const mount = trimmed => {
 const read = [];
 const block = vm.runInNewContext(fmt + '(function(){' + script + '\n})()', { _: s => s, E, baseclass: {extend: o => o}, fs: {trimmed: p => { read.push(p); return trimmed(p); } } });
 return { block, read, types: () => read.filter(p => p.endsWith('/type')).length };
};
const zone = p => Number(p.match(/thermal_zone(\d+)\//)[1]);
// A board whose zone numbers are not the first unit's. Per zone its type and temperature (trimmed, as fs.trimmed gives them):
// zone 9 has a type but no readable temperature, zone 2 one that is not a number, zone 11 cannot be read at all. No pmic zone.
const board = { 5: ['soc_max', '40100'], 7: ['cpu_little0', '75000'], 3: ['md_5g', '85000'], 0: ['md_4g', '74900'], 9: ['nrpa_ntc', null], 2: ['ltepa_ntc', 'garbage'], 12: ['rf_ntc', '84900'] };
const page = mount(p => {
 const z = zone(p), f = p.endsWith('/type') ? 0 : 1;
 if (z == 11) return Promise.reject(new Error('denied'));
 return Promise.resolve(board[z] && board[z][f] != null ? board[z][f] : null);
});

(async () => {
 const { block, read, types } = page;
 assert.equal(block.title, 'Temperature');
 // In the order of the sensors: found by name, whatever their zone numbers; a missing or unreadable one is null
 // (Array.from: the block's array comes from the vm's realm)
 assert.deepEqual(Array.from(await block.load()), [40.1, 75, 85, 74.9, null, null, 84.9, null]);
 assert.equal(types(), 32, 'the types are read on the first poll only');
 await block.load();
 assert.equal(types(), 32);
 assert.deepEqual(read.slice(-7).map(zone), [5, 7, 3, 0, 9, 2, 12], 'then each found zone\'s temperature, once per poll');
 // Four rows of two: label, value, label, value. 75 C and up is warm, 85 C and up hot, just below is plain
 const render = values => block.render(values).children.map(r => r.children.map(text));
 assert.deepEqual(render([40.1, 75, 85, 74.9, null, null, 84.9, null]), [
  ['Main chip', '40.1 °C', 'Processor', '75.0 °C'], ['5G modem', '85.0 °C', '4G modem', '74.9 °C'],
  ['5G power amplifier', '?', '4G power amplifier', '?'], ['RF', '84.9 °C', 'Power supply', '?']]);
 const colour = i => block.render([40.1, 75, 85, 74.9, null, null, 84.9, null]).children[Math.floor(i / 2)].children[(i % 2) * 2 + 1].children[0].attrs.class;
 assert.deepEqual([0, 1, 2, 3, 6].map(colour), ['label', 'label warning', 'label important', 'label', 'label warning']);
 // Before the first poll there are no values
 assert.deepEqual(render(), [['Main chip', '?', 'Processor', '?'], ['5G modem', '?', '4G modem', '?'],
  ['5G power amplifier', '?', '4G power amplifier', '?'], ['RF', '?', 'Power supply', '?']]);
 // A first poll in which nothing can be read looks up the zones again on the next one (here the main chip is zone 2)
 let up = false;
 const late = mount(p => up ? Promise.resolve(p.endsWith('/type') ? (p.includes('thermal_zone2/') ? 'soc_max' : '') : '40100') : Promise.reject(new Error('not ready')));
 assert.deepEqual(Array.from(await late.block.load()), [null, null, null, null, null, null, null, null]);
 assert.equal(late.types(), 32);
 up = true;
 assert.deepEqual(Array.from(await late.block.load()), [40.1, null, null, null, null, null, null, null]);
 assert.equal(late.types(), 64, 'looked up again');
 await late.block.load();
 assert.equal(late.types(), 64, 'and kept once found');
 console.log('x28-thermal luci: ok');
})().catch(e => { console.error(e); process.exit(1); });
