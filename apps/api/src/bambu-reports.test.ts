import { expect, it } from 'vitest';
import { BambuReports } from './bambu-reports.js';

const push = (data: object) => Buffer.from(JSON.stringify({ print: { command: 'push_status', ...data } }));
const full = push({
  gcode_state: 'RUNNING', mc_percent: 42, subtask_id: '99',
  ams: {
    ams_exist_bits: '3', tray_exist_bits: '35', tray_reading_bits: '4',
    ams: [
      { id: '1', tray: [{ id: '1', tray_type: 'ABS', tray_color: '010203FF', remain: -1 },
        { id: '0', tray_type: 'PETG', tray_color: 'C0FFEEFF', remain: 0 }, { id: '2' }, { id: '3' }] },
      { id: '0', tray: [{ id: '0', tray_type: 'PLA', tray_color: 'FF5500FF', remain: 81 },
        { id: '1', tray_type: 'old' }, { id: '2', tray_type: 'old' }, { id: '3' }] },
    ],
  },
  vt_tray: { id: '254', tray_type: 'TPU', tray_color: 'ABCDEF00', remain: 90 },
});

it('maps global hexadecimal sensor bits to unit-local slots without treating missing data as empty', () => {
  const reports = new BambuReports();
  reports.accept(full, 0);
  const { job, slots, external } = reports.snapshot('printer', true, 1);
  expect(job).toEqual({ state: 'RUNNING', progressPercent: 42 });
  expect(slots).toHaveLength(8);
  expect(slots[0]).toMatchObject({ unit: 1, slot: 1, state: 'loaded', material: 'PLA', color: '#FF5500', estimatedPercent: 81 });
  expect(slots[1]).toMatchObject({ state: 'empty', material: null });
  expect(slots[2]).toMatchObject({ state: 'scanning', material: null });
  expect(slots[4]).toMatchObject({ unit: 2, slot: 1, material: 'PETG', estimatedPercent: 0 });
  expect(slots[5]).toMatchObject({ material: 'ABS', estimatedPercent: null });
  expect(external).toEqual({ material: 'TPU', color: '#ABCDEF' });
  reports.accept(push({ ams: { ams_exist_bits: '2', tray_exist_bits: '0' } }), 10);
  expect(reports.snapshot('printer', true, 11).slots).toHaveLength(4);
  reports.accept(push({ ams: { tray_exist_bits: '10' } }), 12);
  expect(reports.snapshot('printer', true, 13).slots[0]).toMatchObject({ state: 'loaded', material: null });
});

it('merges deltas but expires individual readings and never carries old progress to another task', () => {
  const reports = new BambuReports();
  reports.accept(full, 0);
  reports.accept(push({ ams: { ams: [{ id: '0', tray: [{ id: '0', remain: 70 }] }] } }), 100);
  expect(reports.snapshot('p', true, 101).slots[0]).toMatchObject({ estimatedPercent: 70, material: 'PLA' });
  reports.accept(push({ mc_percent: 60 }), 119_000);
  const status = reports.snapshot('p', true, 120_001);
  expect(status.connection).toBe('receiving');
  expect(status.slots[0]).toMatchObject({ state: 'stale', material: null, estimatedPercent: null });
  expect(status.external).toBeNull();
  expect(status.job).toEqual({ state: null, progressPercent: 60 });
  reports.accept(push({ subtask_id: '100', gcode_state: 'PREPARE' }), 122_000);
  expect(reports.snapshot('p', true, 122_001).job).toEqual({ state: 'PREPARE', progressPercent: null });
  expect(reports.snapshot('p', true, 242_000).connection).toBe('stale');
});

it('accepts partial first reports without inventing presence, progress, a job state or a fresh snapshot', () => {
  const reports = new BambuReports();
  for (const data of [Buffer.from('{'), push({ command: 'other', gcode_state: 'RUNNING' }),
    push({ vt_tray: { tray_color: 'red' } }), push({ ams: { ams: [{ id: '2', tray: [{ id: '3', remain: -1 }] }] } }),
    push({ mc_percent: 101, ams: { tray_exist_bits: '0xjunk' } }), push({ nozzle_temper: 25 })]) {
    expect(reports.accept(data, 1)).toBe(false);
  }
  expect(reports.snapshot('p', true, 2)).toMatchObject({ connection: 'waiting', lastReportAt: null, slots: [] });
  reports.accept(push({ ams: { ams: [{ id: '2', tray: [{ id: 3, tray_type: 'PLA', tray_color: 'red', remain: 57 }] }] } }), 3);
  const status = reports.snapshot('p', true, 4);
  expect(status.slots[3]).toMatchObject({ unit: 3, slot: 4, state: 'unknown', color: null, estimatedPercent: null });
  expect(status.job).toEqual({ state: null, progressPercent: null });
});

it('holds early masks until topology arrives and hides incoming scan details until scanning ends', () => {
  const reports = new BambuReports();
  reports.accept(push({ ams: { tray_exist_bits: '10', tray_reading_bits: '10' }, subtask_id: '1', mc_percent: 22 }), 1);
  expect(reports.snapshot('p', true, 2).slots).toEqual([]);
  reports.accept(push({ ams: { ams_exist_bits: '3', ams: [{ id: '1', tray: [{ id: '0', tray_type: 'PETG', remain: 80 }] }] },
    subtask_id: '1', gcode_state: 'RUNNING' }), 3);
  expect(reports.snapshot('p', true, 4).slots[4]).toMatchObject({ state: 'scanning', material: null, estimatedPercent: null });
  reports.accept(push({ ams: { tray_reading_bits: '0' }, gcode_state: 'PAUSE' }), 5);
  const status = reports.snapshot('p', true, 6);
  expect(status.slots[4]).toMatchObject({ state: 'loaded', material: 'PETG', estimatedPercent: 80 });
  expect(status.job).toEqual({ state: 'PAUSE', progressPercent: 22 });
});
