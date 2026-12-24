import type { AmsSlot, PrinterStatus, SpoolDetails } from '@print-pantry/contracts';

const lifetime = 120_000;
const filamentFields = new Set(['command', 'sequence_id', 'msg', 'ams', 'vt_tray']);
type Observation<T> = { value: T; at: number };
type Spool = {
  material?: Observation<string>;
  color?: Observation<string>;
  remain?: Observation<number>;
};
type Slot = Spool & { present?: Observation<boolean>; scanning?: Observation<boolean> };

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function index(id: unknown) {
  return /^[0-3]$/.test(typeof id === 'number' || typeof id === 'string' ? String(id) : '') ? Number(id) : null;
}

function mask(value: unknown) {
  return typeof value === 'string' && /^[\da-f]{1,8}$/i.test(value) ? parseInt(value, 16) : null;
}

function percent(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
}

function fresh<T>(observation: Observation<T> | undefined, now: number) {
  return observation && now - observation.at < lifetime ? observation.value : null;
}

function updateSpool(spool: Spool, tray: Record<string, unknown>, at: number, includeAmount = true) {
  const material = typeof tray.tray_type === 'string' ? tray.tray_type.trim() : '';
  const color = typeof tray.tray_color === 'string' && /^[\da-f]{6}([\da-f]{2})?$/i.test(tray.tray_color)
    ? `#${tray.tray_color.slice(0, 6).toUpperCase()}` : null;
  if ((material && spool.material && material !== spool.material.value) ||
      (color && spool.color && color !== spool.color.value)) {
    delete spool.remain;
    delete spool.material;
    delete spool.color;
  }
  if ('tray_type' in tray) spool.material = material && material.length <= 40 ? { value: material, at } : undefined;
  if ('tray_color' in tray) spool.color = color ? { value: color, at } : undefined;
  if (includeAmount && 'remain' in tray) {
    const value = percent(tray.remain);
    spool.remain = value === null ? undefined : { value, at };
  }
  return !!(('tray_type' in tray && spool.material) || ('tray_color' in tray && spool.color) ||
    (includeAmount && 'remain' in tray && spool.remain));
}

function details(spool: Spool, now: number): SpoolDetails {
  return { material: fresh(spool.material, now), color: fresh(spool.color, now) };
}

// A status push can be just one changed field. Never renew unrelated observations.
export class BambuReports {
  private lastReport?: number;
  private state?: Observation<string>;
  private progress?: Observation<number>;
  private task?: string;
  private attemptKey?: Observation<string>;
  private completeJob = false;
  private external: Spool = {};
  private units = new Map<number, { known: boolean; slots: Slot[] }>();

  accept(payload: Buffer, at = Date.now()) {
    if (payload.length > 512 * 1024) return false;
    let message: unknown;
    try { message = JSON.parse(payload.toString('utf8')); }
    catch (error) { if (error instanceof SyntaxError) return false; throw error; }
    if (!record(message) || !record(message.print) || message.print.command !== 'push_status') return false;
    const report = message.print;
    let observed = false;
    // Unlike printer-wide readings, an association must come from one complete push.
    if (Object.keys(report).some(field => !filamentFields.has(field))) {
      const key = typeof report.subtask_name === 'string' && /^PP-([a-f0-9]{32})$/.exec(report.subtask_name);
      // A delta can invalidate progress without ruling out a duplicate on another printer.
      if (key) this.attemptKey = { value: key[1], at };
      else if (typeof report.subtask_name === 'string' && report.subtask_name) this.attemptKey = undefined;
      this.completeJob = !!key && typeof report.gcode_state === 'string' &&
        ['RUNNING', 'PAUSE', 'FINISH', 'FAILED'].includes(report.gcode_state) && percent(report.mc_percent) !== null;
    }
    if (typeof report.subtask_id === 'string' && this.task !== report.subtask_id) {
      this.task = report.subtask_id;
      this.state = this.progress = undefined;
    }
    if (typeof report.gcode_state === 'string' && /^[A-Z_]{1,32}$/.test(report.gcode_state)) {
      if (this.state?.value !== report.gcode_state && (['IDLE', 'PREPARE'].includes(report.gcode_state) ||
          (this.state && ['FINISH', 'FAILED', 'IDLE'].includes(this.state.value)))) this.progress = undefined;
      this.state = { value: report.gcode_state, at };
      observed = true;
    }
    if ('mc_percent' in report) {
      const value = percent(report.mc_percent);
      this.progress = value === null ? undefined : { value, at };
      observed ||= value !== null;
    }
    if (record(report.vt_tray) && updateSpool(this.external, report.vt_tray, at, false)) observed = true;
    if (record(report.ams) && this.updateUnits(report.ams, at)) observed = true;
    if (observed) this.lastReport = at;
    return observed;
  }

  jobEvidence(now: number) {
    if (!this.attemptKey || !fresh(this.attemptKey, now) || now < this.attemptKey.at) return null;
    return { key: this.attemptKey.value, remainingMs: this.completeJob ? this.attemptKey.at + lifetime - now : null };
  }

  private updateUnits(ams: Record<string, unknown>, at: number) {
    const units = mask(ams.ams_exist_bits);
    const present = mask(ams.tray_exist_bits);
    const reading = mask(ams.tray_reading_bits);
    let observed = units !== null || present !== null || reading !== null;
    for (let unit = 0; unit < 4; unit++) {
      if (units !== null && !(units & (1 << unit))) {
        this.units.delete(unit);
        continue;
      }
      const data = Array.isArray(ams.ams) ? ams.ams.find(item => record(item) && index(item.id) === unit) : undefined;
      // Global masks may arrive before topology. Cache the bits without inventing units.
      if (units === null && present === null && reading === null && !data) continue;
      const group = this.units.get(unit) ?? { known: false, slots: Array.from({ length: 4 }, (): Slot => ({})) };
      group.known ||= units !== null;
      this.units.set(unit, group);
      const { slots } = group;
      for (let slot = 0; slot < 4; slot++) {
        const bit = 1 << (4 * unit + slot);
        const item = slots[slot];
        const wasScanning = fresh(item.scanning, at);
        if (present !== null) item.present = { value: !!(present & bit), at };
        if (reading !== null) item.scanning = { value: !!(reading & bit), at };
        const tray = record(data) && Array.isArray(data.tray)
          ? data.tray.find(t => record(t) && index(t.id) === slot) : undefined;
        if (fresh(item.present, at) === false || (!wasScanning && fresh(item.scanning, at))) {
          slots[slot] = { present: item.present, scanning: item.scanning };
        } else if (record(tray) && updateSpool(item, tray, at)) {
          group.known = true;
          observed = true;
        }
      }
      if (data && (present !== null || reading !== null || slots.some(slot => fresh(slot.present, at) !== null))) {
        group.known = true;
      }
    }
    return observed;
  }

  snapshot(printerId: string, connected: boolean, now = Date.now()): PrinterStatus {
    const connection = !connected ? 'disconnected' : this.lastReport === undefined ? 'waiting'
      : now - this.lastReport >= lifetime ? 'stale' : 'receiving';
    const slots: AmsSlot[] = [];
    for (const [unit, group] of [...this.units].sort(([a], [b]) => a - b)) {
      if (!group.known) continue;
      group.slots.forEach((item, i) => {
        const present = fresh(item.present, now);
        const scanning = fresh(item.scanning, now);
        const state = connection !== 'receiving' || (item.scanning?.value && scanning === null) ? 'stale'
          : scanning ? 'scanning' : present === false ? 'empty'
          : present ? 'loaded' : item.present || item.scanning?.value ? 'stale' : 'unknown';
        slots.push({ unit: unit + 1, slot: i + 1, state, ...details(state === 'loaded' ? item : {}, now),
          estimatedPercent: state === 'loaded' ? fresh(item.remain, now) : null });
      });
    }
    const external = details(this.external, now);
    return {
      printerId, connection, lastReportAt: this.lastReport === undefined ? null : new Date(this.lastReport).toISOString(),
      activeAttempt: null,
      job: connected ? { state: fresh(this.state, now), progressPercent: fresh(this.progress, now) }
        : { state: null, progressPercent: null },
      slots, external: connected && (external.material || external.color) ? external : null,
    };
  }
}
