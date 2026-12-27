import { X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { isAbsolute } from 'node:path';
import { connect } from 'node:tls';
import { MqttClient } from 'mqtt';
import type { FastifyInstance } from 'fastify';
import type { PrinterStatus } from '@print-pantry/contracts';
import type { createAuth } from './auth.js';
import { type Pool, RequestError, uuid } from './print-core.js';
import { registerPrinterActions } from './print-settings.js';
import { BambuReports, record } from './bambu-reports.js';

interface Device {
  printerId: string;
  host: string;
  serial: string;
  accessCode: string;
  ca: Buffer;
}

async function readConfigFile(path: string, privateFile: boolean) {
  if (!isAbsolute(path)) throw new Error('Expected an absolute configuration path');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & (privateFile ? 0o077 : 0o022)) || info.size > 64 * 1024) {
      throw new Error('Invalid printer configuration file or permissions');
    }
    return await file.readFile();
  } finally { await file.close(); }
}

async function configuration(path: string): Promise<Device[]> {
  const entries: unknown = JSON.parse((await readConfigFile(path, true)).toString('utf8'));
  if (!Array.isArray(entries) || !entries.length) throw new Error('Expected a list of printers');
  const devices: Device[] = [];
  for (const entry of entries) {
    if (!record(entry) || Object.keys(entry).length !== 5) throw new Error('Invalid printer configuration');
    const { printerId, host, serial, accessCode, caFile } = entry;
    if (typeof printerId !== 'string' || !new RegExp(uuid).test(printerId) ||
        typeof host !== 'string' || !isIPv4(host) || !/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|127\.)/.test(host) ||
        typeof serial !== 'string' || !/^[A-Z0-9]{15}$/.test(serial) ||
        typeof accessCode !== 'string' || !/^[a-zA-Z0-9]{8}$/.test(accessCode) ||
        typeof caFile !== 'string' ||
        devices.some(d => d.printerId === printerId.toLowerCase() || d.serial === serial || d.host === host)) {
      throw new Error('Invalid or duplicate printer');
    }
    const ca = await readConfigFile(caFile, false);
    if (!ca.toString().startsWith('-----BEGIN CERTIFICATE-----') || !new X509Certificate(ca).ca) {
      throw new Error('Invalid printer CA');
    }
    devices.push({ printerId: printerId.toLowerCase(), host, serial, accessCode, ca });
  }
  return devices;
}

function monitor(device: Device, server: FastifyInstance) {
  const topic = `device/${device.serial}/report`;
  let reports = new BambuReports();
  let session: BambuReports | undefined;
  const client = new MqttClient(() => connect({
    host: device.host, port: 8883, servername: device.serial, ca: device.ca,
    rejectUnauthorized: true, minVersion: 'TLSv1.2',
  }), {
    // Keep the access code out of mqtt-packet's string debug trace.
    username: 'bblp', password: Buffer.from(device.accessCode), log: () => undefined,
    clean: true, manualConnect: true,
    resubscribe: false, reconnectPeriod: 15_000, connectTimeout: 10_000,
  });
  client.on('packetreceive', packet => {
    // Retry "server unavailable", but don't keep retrying rejected credentials.
    if (packet.cmd === 'connack') client.options.reconnectOnConnackError = packet.returnCode === 3;
  });
  client.on('connect', () => {
    // A broker can send the first report before MQTT.js delivers the SUBACK callback.
    const incoming = new BambuReports();
    session = incoming;
    client.subscribe(topic, { qos: 0 }, (error, grants) => {
      if (session !== incoming) return;
      if (error || grants?.[0]?.qos !== 0) {
        session = undefined;
        server.log.warn('Printer report subscription failed');
        client.stream.destroy();
        return;
      }
      reports = incoming;
    });
  });
  client.on('message', (name, payload, packet) => {
    if (name === topic && !packet.retain) session?.accept(payload);
  });
  client.on('close', () => { session = undefined; });
  client.on('error', () => {
    session = undefined;
    server.log.warn('Printer status connection failed');
  });
  client.connect();
  return {
    printerId: device.printerId,
    snapshot: (now: number) => ({
      status: reports.snapshot(device.printerId, session === reports, now),
      evidence: session === reports ? reports.jobEvidence(now) : null,
    }),
    close: () => client.endAsync(true),
  };
}

type ActiveAttempt = { id: string; requestId: string; printerId: string };
type ObservedPrinter = { status: PrinterStatus; evidence: ReturnType<BambuReports['jobEvidence']> };

export function matchAttempts(reports: ObservedPrinter[], attempts: ActiveAttempt[]): PrinterStatus[] {
  return reports.map(({ status, evidence }) => {
    const assigned = attempts.filter(attempt => attempt.printerId === status.printerId);
    if (assigned.length !== 1) return status;
    const { id, requestId } = assigned[0];
    const key = id.replaceAll('-', '');
    const matched = status.connection === 'receiving' && evidence?.key === key &&
      reports.filter(report => report.evidence?.key === key).length === 1;
    return { ...status, activeAttempt: { requestId, reference: `PP-${key}`, matchRemainingMs: matched ? evidence.remainingMs : null } };
  });
}

export function registerPrinterStatus(server: FastifyInstance, pool: Pool, auth: ReturnType<typeof createAuth>, path?: string) {
  const listeners: ReturnType<typeof monitor>[] = [];
  let unavailable = false;
  server.addHook('onReady', async () => {
    if (!path) return;
    try {
      const devices = await configuration(path);
      const { rows } = await pool.query('SELECT id FROM printers WHERE id = ANY($1::uuid[])', [devices.map(d => d.printerId)]);
      if (rows.length !== devices.length) throw new Error('Unknown printer');
      for (const device of devices) listeners.push(monitor(device, server));
    } catch {
      // Files, JSON parse errors and broker errors can include private connection data.
      unavailable = true;
      server.log.error('Printer monitoring unavailable. Check BAMBU_CONFIG_FILE, CA files and printer IDs.');
      await Promise.all(listeners.splice(0).map(listener => listener.close()));
    }
  });
  server.addHook('onClose', async () => { await Promise.all(listeners.map(listener => listener.close())); });
  registerPrinterActions(server, pool, auth, id => {
    if (unavailable) throw new RequestError(503, 'Check printer monitoring settings before making this change.');
    return listeners.find(listener => listener.printerId === id)?.snapshot(Date.now()).status;
  });
  server.get('/printer-status', { preHandler: auth.operatorOnly }, async (_request, reply) => {
    if (unavailable) return reply.code(503).send({ error: 'Printer monitoring unavailable. Check server configuration.' });
    if (!listeners.length) return { printers: [] };
    const { rows } = await pool.query<ActiveAttempt>(
      `SELECT a.id, a.request_id AS "requestId", a.printer_id AS "printerId"
       FROM print_attempts a JOIN print_requests r ON r.id = a.request_id
       WHERE a.status = 'printing' AND r.status = 'printing' AND a.printer_id = ANY($1::uuid[])
         AND r.printer->>'id' = a.printer_id::text`,
      [listeners.map(listener => listener.printerId)],
    );
    const now = Date.now();
    return { printers: matchAttempts(listeners.map(listener => listener.snapshot(now)), rows) };
  });
  return (id: string) => listeners.find(listener => listener.printerId === id)?.snapshot(Date.now()).status;
}
