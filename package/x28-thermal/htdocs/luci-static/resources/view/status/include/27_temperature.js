'use strict';
'require baseclass';
'require fs';

// Status > Overview: the board's temperatures from the kernel's thermal zones, in thousandths of a degree (docs/THERMAL.md has the
// measurements). The zones are looked up by name, once per page, so no board's zone numbers are assumed. The overview polls its
// includes, so the block refreshes with the page; a sensor that cannot be read shows "?".
// 85 C is the first trip point of the main zone: from 75 C a value is shown warm, from 85 C hot.
var sensors = [
	[ 'soc_max', _('Main chip') ], [ 'cpu_little0', _('Processor') ],
	[ 'md_5g', _('5G modem') ], [ 'md_4g', _('4G modem') ],
	[ 'nrpa_ntc', _('5G power amplifier') ], [ 'ltepa_ntc', _('4G power amplifier') ],
	[ 'rf_ntc', _('RF') ], [ 'pmic', _('Power supply') ]
];

var zones;  // each sensor's zone number; -1 when the board does not have it

function text(path) {
	return fs.trimmed(path).then(function(value) { return value || ''; }, function() { return ''; });
}

function locate() {
	var reads = [], i;

	for (i = 0; i < 32; i++)  // more zones than an X28 has
		reads.push(text('/sys/class/thermal/thermal_zone%d/type'.format(i)));

	return Promise.all(reads).then(function(types) {
		var found = sensors.map(function(sensor) { return types.indexOf(sensor[0]); });

		if (found[0] >= 0)  // a lookup that found nothing (a failed read) is not kept
			zones = found;

		return found;
	});
}

function temperature(zone) {
	return text('/sys/class/thermal/thermal_zone%d/temp'.format(zone)).then(function(value) {
		value = parseInt(value, 10);

		return isNaN(value) ? null : value / 1000;
	});
}

function cells(sensor, value) {
	var label = 'label';

	if (value != null && value >= 85)
		label += ' important';
	else if (value != null && value >= 75)
		label += ' warning';

	return [ E('td', { 'class': 'td left', 'width': '25%' }, sensor[1]),
		E('td', { 'class': 'td left', 'width': '25%' },
			(value == null) ? '?' : E('span', { 'class': label }, '%.1f °C'.format(value))) ];
}

return baseclass.extend({
	title: _('Temperature'),

	load: function() {
		return Promise.resolve(zones || locate()).then(function(found) {
			return Promise.all(found.map(function(zone) { return (zone < 0) ? null : temperature(zone); }));
		});
	},

	render: function(temperatures) {
		var table = E('table', { 'class': 'table' }), i, row, right;

		for (i = 0; i < sensors.length; i += 2) {
			row = E('tr', { 'class': 'tr' }, cells(sensors[i], temperatures ? temperatures[i] : null));
			right = cells(sensors[i + 1], temperatures ? temperatures[i + 1] : null);
			while (right.length)
				row.appendChild(right.shift());
			table.appendChild(row);
		}

		return table;
	}
});
