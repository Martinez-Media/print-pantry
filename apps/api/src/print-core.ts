import type { FastifyReply } from 'fastify';
import type { PoolClient } from 'pg';
import type { createPool } from '@print-pantry/db';
import type { PrintIntent, PrintPreference, PrintSwatch } from '@print-pantry/contracts';
import type { User } from './auth.js';
import { libraryError } from './catalog.js';

export type Pool = ReturnType<typeof createPool>;
export type Connection = Pool | PoolClient;
type QueueState = { revision: number; selected_next_id: string | null };

export const uuid = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
export const idSchema = { type: 'string', pattern: uuid } as const;
export const idParams = { type: 'object', required: ['id'], properties: { id: idSchema } } as const;
export const revisionSchema = { type: 'integer', minimum: 0 } as const;
export const noteSchema = { type: ['string', 'null'], maxLength: 2000 } as const;
export const quantitySchema = { type: 'integer', minimum: 1, maximum: 100 } as const;
export const selectionSchema = { type: 'array', minItems: 1, items: {
  type: 'object', additionalProperties: false, required: ['assetId', 'versionId'],
  properties: { assetId: idSchema, versionId: idSchema, count: quantitySchema },
} } as const;
export const preferenceSchema = {
  type: 'object', additionalProperties: false, required: ['kind'],
  properties: {
    kind: { type: 'string', enum: ['operator', 'swatch', 'special'] },
    swatchId: idSchema, description: { type: 'string', pattern: '\\S', maxLength: 2000 },
  },
  oneOf: [
    { properties: { kind: { const: 'operator' } }, maxProperties: 1 },
    { properties: { kind: { const: 'swatch' } }, required: ['swatchId'], maxProperties: 2 },
    { properties: { kind: { const: 'special' } }, required: ['description'], maxProperties: 2 },
  ],
} as const;
export const intentSchema = {
  type: 'object', additionalProperties: false, required: ['quantity', 'preference'],
  properties: { quantity: quantitySchema, preference: preferenceSchema, variantNote: noteSchema },
} as const;

export class RequestError extends Error {
  constructor(readonly status: number, message: string, readonly currentRevision?: number) {
    super(message);
  }
}

export function errorReply(reply: FastifyReply, error: unknown) {
  if (!(error instanceof RequestError)) return libraryError(reply, error);
  return reply.code(error.status).send({
    error: error.message,
    ...(error.currentRevision === undefined ? {} : { currentRevision: error.currentRevision }),
  });
}

export function text(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

export function fileAccess(user: User & { canAccessSourceFiles?: boolean }) {
  return user.role === 'operator' || user.canAccessSourceFiles !== false;
}

export function normalizeIntent({ quantity, preference, variantNote }: PrintIntent): PrintIntent {
  return { quantity, variantNote: text(variantNote), preference: preference.kind === 'special'
    ? { kind: 'special', description: preference.description.trim() } : preference };
}

export async function swatchFor(client: PoolClient, preference?: PrintPreference) {
  if (preference?.kind !== 'swatch') return null;
  const [swatch] = (await client.query<PrintSwatch>(
    'SELECT * FROM print_swatches WHERE id = $1 AND available FOR SHARE', [preference.swatchId],
  )).rows;
  if (!swatch) throw new RequestError(409, 'Swatch is unavailable; refresh and choose another preference');
  return swatch;
}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export function readQueue<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
  return transaction(pool, work, true);
}

export async function withQueueMutation<T>(
  pool: Pool, expectedRevision: number | undefined, work: (client: PoolClient, state: QueueState) => Promise<T>,
): Promise<{ value: T; revision: number }> {
  return transaction(pool, async (client) => {
    const locked = await client.query<QueueState>(
      'SELECT revision, selected_next_id FROM request_queue_state WHERE id = 1 FOR UPDATE',
    );
    const state = locked.rows[0];
    if (!state) throw new Error('Request queue state is missing; apply database migrations');
    if (expectedRevision !== undefined && state.revision !== expectedRevision) {
      throw new RequestError(409, 'Queue changed; refresh it and retry with the current revision', state.revision);
    }
    const value = await work(client, state);
    const updated = await client.query<QueueState>(
      'UPDATE request_queue_state SET revision = revision + 1 WHERE id = 1 RETURNING revision',
    );
    return { value, revision: updated.rows[0].revision };
  });
}
