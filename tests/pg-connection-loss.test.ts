import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Server } from 'node:http';
import express from 'express';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  describeErrorForLog,
  hardenPgPool,
  isConnectionLossError,
  markClientBrokenIfConnectionLost,
  sanitizeForLog,
} from '../src/db/pg-resilience.js';
import { errorHandler } from '../src/middlewares/error-handler.js';

/**
 * Coupure de la connexion PostgreSQL en pleine requête (comme Neon qui ferme une connexion) :
 * le serveur répond 503 « Connexion perdue, nouvel essai en cours… », détruit la connexion abîmée
 * et continue de servir les requêtes suivantes. Sans le correctif, le processus s'arrêtait
 * (« Emitted 'error' event on Client instance »).
 *
 * Un faux serveur PostgreSQL (protocole v3 minimal) permet de couper la connexion à volonté.
 */

type CutMode = 'none' | 'fatal-57P01' | 'reset';
let cutMode: CutMode = 'none';
let connectionsOpened = 0;
const sockets = new Set<net.Socket>();

function msg(type: string, body: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), len, body]);
}
const cstr = (s: string) => Buffer.from(`${s}\0`);
const authOk = () => msg('R', Buffer.from([0, 0, 0, 0]));
const ready = () => msg('Z', Buffer.from('I'));
const commandComplete = (tag: string) => msg('C', cstr(tag));
const fatal57P01 = () =>
  msg('E', Buffer.concat([cstr('SFATAL'), cstr('VFATAL'), cstr('C57P01'), cstr('Mterminating connection due to administrator command'), Buffer.from([0])]));

const fakePg = net.createServer((socket) => {
  connectionsOpened++;
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => {});
  let buf = Buffer.alloc(0);
  let started = false;
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (!started) {
        if (buf.length < 4) return;
        const len = buf.readInt32BE(0);
        if (buf.length < len) return;
        buf = buf.subarray(len);
        started = true;
        socket.write(Buffer.concat([authOk(), ready()]));
        continue;
      }
      if (buf.length < 5) return;
      const type = String.fromCharCode(buf[0]);
      const len = buf.readInt32BE(1);
      if (buf.length < len + 1) return;
      const body = buf.subarray(5, len + 1);
      buf = buf.subarray(len + 1);
      if (type === 'X') { socket.end(); return; }
      if (type !== 'Q') continue;
      const sql = body.toString('utf8').replace(/\0$/, '').trim();
      if (cutMode !== 'none' && /^SELECT/i.test(sql)) {
        const mode = cutMode;
        cutMode = 'none';
        if (mode === 'fatal-57P01') { socket.end(fatal57P01()); } else { socket.resetAndDestroy(); }
        return;
      }
      const tag = /^BEGIN/i.test(sql) ? 'BEGIN' : /^COMMIT/i.test(sql) ? 'COMMIT' : /^ROLLBACK/i.test(sql) ? 'ROLLBACK' : 'SELECT 0';
      socket.write(Buffer.concat([commandComplete(tag), ready()]));
    }
  });
});

let pool: any;
let server: Server;
let baseUrl = '';

async function get(p: string) {
  const r = await fetch(baseUrl + p);
  return { status: r.status, body: await r.json() };
}

beforeAll(async () => {
  await new Promise<void>((resolve) => fakePg.listen(0, '127.0.0.1', () => resolve()));
  const port = (fakePg.address() as net.AddressInfo).port;
  pool = new pg.Pool({ host: '127.0.0.1', port, user: 'test', database: 'test', password: 'x', ssl: false, max: 3, idleTimeoutMillis: 60_000 });
  hardenPgPool(pool, 'TEST');

  const app = express();
  app.get('/ping', (_req, res) => { res.json({ ok: true }); });
  // Même déroulé qu'une transaction métier (withTenantContext) : BEGIN, requête, COMMIT, libération
  app.get('/data', async (_req, res, next) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1');
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (err) {
      markClientBrokenIfConnectionLost(client, err);
      next(err);
    } finally {
      client.release();
    }
  });
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool?.end().catch(() => {});
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => fakePg.close(() => resolve()));
});

describe('Coupure de la connexion PostgreSQL', () => {
  it('connexion fermée par le serveur (57P01, cas Neon) en pleine requête : 503 clair, connexion détruite, serveur toujours disponible', async () => {
    expect((await get('/data')).status).toBe(200);
    const before = connectionsOpened;

    cutMode = 'fatal-57P01';
    const cut = await get('/data');
    expect(cut.status).toBe(503);
    expect(cut.body).toEqual({ success: false, code: 'DB_CONNECTION_LOST', error: 'Connexion perdue, nouvel essai en cours…' });

    // La connexion abîmée n'est pas rendue au pool : la requête suivante en ouvre une neuve
    const after = await get('/data');
    expect(after.status).toBe(200);
    expect(connectionsOpened).toBe(before + 1);
    expect((await get('/ping')).status).toBe(200);
  });

  it('coupure réseau brutale (ECONNRESET) en pleine requête : même comportement', async () => {
    cutMode = 'reset';
    const cut = await get('/data');
    expect(cut.status).toBe(503);
    expect(cut.body.code).toBe('DB_CONNECTION_LOST');
    for (let i = 0; i < 3; i++) expect((await get('/data')).status).toBe(200);
  });

  it('connexion au repos fermée par le serveur : aucune erreur non gérée, requêtes suivantes servies', async () => {
    expect((await get('/data')).status).toBe(200);
    for (const s of [...sockets]) s.end(fatal57P01()); // toutes les connexions au repos du pool
    await new Promise((r) => setTimeout(r, 100));
    expect((await get('/data')).status).toBe(200);
    expect(pool.totalCount).toBeGreaterThan(0);
  });

  it('classement des erreurs et journaux sans adresse de base ni secret', () => {
    expect(isConnectionLossError({ code: '57P01', message: 'terminating connection due to administrator command' })).toBe(true);
    expect(isConnectionLossError({ code: 'ECONNRESET', message: 'read ECONNRESET' })).toBe(true);
    expect(isConnectionLossError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isConnectionLossError({ code: '23505', message: 'duplicate key value' })).toBe(false);
    expect(isConnectionLossError({ code: 'P0001', message: 'Remise supérieure au sous-total' })).toBe(false);

    const leaked = 'échec postgresql://neondb_owner:S3cret@ep-sparkling-haze-be25tfub.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=require password=abc';
    const clean = sanitizeForLog(leaked);
    expect(clean).not.toMatch(/S3cret|neondb_owner|neon\.tech|ep-sparkling|abc/);
    expect(describeErrorForLog({ code: 'ECONNRESET', message: leaked })).toMatch(/^\[ECONNRESET\] échec <adresse-base>/);
  });
});

describe('Filet de sécurité du processus', () => {
  it('promesse rejetée non gérée et exception non rattrapée : journalisées, le serveur continue', () => {
    const repo = path.resolve(__dirname, '..');
    const script = `
      import { installProcessGuards } from './src/db/pg-resilience.ts';
      installProcessGuards();
      Promise.reject(new Error('rejet postgresql://u:secret@hote.neon.tech/db'));
      setTimeout(() => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); }, 10);
      setTimeout(() => { console.log('PROCESSUS-TOUJOURS-ACTIF'); process.exit(0); }, 200);
    `;
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: repo, encoding: 'utf8', timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('PROCESSUS-TOUJOURS-ACTIF');
    expect(r.stderr).toMatch(/promesse rejetée non gérée/);
    expect(r.stderr).toMatch(/exception non gérée \(uncaughtException\) : \[ECONNRESET\]/);
    expect(r.stderr).not.toMatch(/secret|neon\.tech/);
  });
});
