import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { CENTRAL_ACCESS_USERNAMES } from '../config/modules.js';
import { getPool } from '../db/pg.js';
import { hashPasswordForStorage } from '../repositories/userRepository.js';
import { recordAccessAudit } from '../services/authorizationService.js';

const AUDIT_ACTION = 'ACCESS_CENTRALIZED';
const DISPLAY_NAMES: Record<(typeof CENTRAL_ACCESS_USERNAMES)[number], string> = {
  ulysses: 'Ulysses',
  qmape: 'QMAPE',
};

/**
 * Deixa ulysses e qmape como ADMIN, com senha temporária e troca obrigatória,
 * e encerra todas as sessões. Outras contas não são apagadas nem alteradas:
 * o login por senha delas é barrado em canUsePasswordLogin.
 */
export async function centralizeAccess(client: pg.PoolClient, password: string): Promise<boolean> {
  if (!password) throw new Error('Defina INITIAL_ACCESS_PASSWORD.');
  await client.query('BEGIN');
  try {
    await client.query('LOCK TABLE app_users IN SHARE ROW EXCLUSIVE MODE');
    const done = await client.query(`SELECT 1 FROM app_access_audit WHERE action = $1 LIMIT 1`, [AUDIT_ACTION]);
    if (done.rows.length > 0) {
      await client.query('ROLLBACK');
      return false;
    }
    for (const username of CENTRAL_ACCESS_USERNAMES) {
      const passwordHash = await hashPasswordForStorage(password);
      const updated = await client.query<{ id: number }>(
        `UPDATE app_users
            SET password_hash = $2, role = 'ADMIN', active = true,
                must_change_password = true, updated_at = NOW()
          WHERE LOWER(username) = $1
          RETURNING id`,
        [username, passwordHash]
      );
      const id = updated.rows[0]?.id ?? (await client.query<{ id: number }>(
        `INSERT INTO app_users (username, name, email, password_hash, role, active, must_change_password)
         VALUES ($1, $2, NULL, $3, 'ADMIN', true, true)
         RETURNING id`,
        [username, DISPLAY_NAMES[username], passwordHash]
      )).rows[0].id;
      await recordAccessAudit(
        { actorUserId: null, targetUserId: id, action: AUDIT_ACTION, resourceType: 'user', resourceId: id },
        client
      );
    }
    await client.query('DELETE FROM app_sessions');
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main(): Promise<void> {
  const client = await getPool().connect();
  try {
    const changed = await centralizeAccess(client, process.env.INITIAL_ACCESS_PASSWORD ?? '');
    console.log(changed ? '[centralize-access] concluido' : '[centralize-access] ja executado; nada alterado');
  } finally {
    client.release();
    await getPool().end();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error('[centralize-access] falhou', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
