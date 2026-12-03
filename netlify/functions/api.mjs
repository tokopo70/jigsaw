// netlify/functions/api.mjs

const TURSO_URL = process.env.TURSO_URL;
const TURSO_TOKEN = process.env.TURSO_TOKEN;

function toArg(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number')
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  return { type: 'text', value: String(v) };
}

async function sql(query, params = []) {
  if (!TURSO_URL || !TURSO_TOKEN) {
    throw new Error('ยังไม่ได้ตั้งค่า TURSO_URL หรือ TURSO_TOKEN บน Netlify');
  }
  const url = TURSO_URL.replace(/^libsql:\/\//, 'https://').replace(/\/$/, '') + '/v2/pipeline';
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + TURSO_TOKEN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql: query, args: params.map(toArg) } },
        { type: 'close' }
      ]
    })
  });
  if (!res.ok) throw new Error('Turso HTTP ' + res.status);
  const data = await res.json();
  const r = data.results[0];
  if (r.type === 'error') throw new Error(r.error.message);

  const { cols, rows, affected_row_count } = r.response.result;
  const out = rows.map(row => {
    const obj = {};
    row.forEach((cell, i) => {
      obj[cols[i].name] = cell.type === 'null' ? null
        : cell.type === 'integer' ? Number(cell.value)
        : cell.value;
    });
    return obj;
  });
  return { rows: out, affected: affected_row_count };
}

let tablesInitialized = false;
async function ensureTables() {
  if (tablesInitialized) return;
  await sql(`CREATE TABLE IF NOT EXISTS results (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      player_name TEXT    NOT NULL,
      pieces      INTEGER NOT NULL,
      time_ms     INTEGER NOT NULL,
      moves       INTEGER NOT NULL,
      mode        TEXT    NOT NULL,
      room_code   TEXT,
      created_at  TEXT    NOT NULL)`);
  await sql(`CREATE TABLE IF NOT EXISTS rooms (
      code           TEXT PRIMARY KEY,
      pieces         INTEGER NOT NULL,
      image          TEXT    NOT NULL,
      order_json     TEXT    NOT NULL,
      host_name      TEXT    NOT NULL,
      guest_name     TEXT,
      status         TEXT    NOT NULL DEFAULT 'waiting',
      started_at     INTEGER,
      host_progress  INTEGER DEFAULT 0,
      guest_progress INTEGER DEFAULT 0,
      host_time      INTEGER,
      guest_time     INTEGER,
      created_at     INTEGER NOT NULL)`);
  tablesInitialized = true;
}

export default async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405 });
  }

  try {
    await ensureTables();
    const { action, payload = {} } = await req.json();

    switch (action) {
      case 'ping': {
        return Response.json({ ok: true });
      }

      case 'saveResult': {
        const { player_name, pieces, time_ms, moves, mode, room_code } = payload;
        if (!player_name || typeof time_ms !== 'number' || time_ms < 0) {
          return Response.json({ error: 'ข้อมูลไม่ถูกต้อง' }, { status: 400 });
        }
        await sql(
          `INSERT INTO results (player_name, pieces, time_ms, moves, mode, room_code, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [String(player_name).slice(0, 30), Number(pieces), Math.round(time_ms), Number(moves), String(mode), room_code ?? null, new Date().toISOString()]
        );
        return Response.json({ ok: true });
      }

      case 'getBoard': {
        const p = payload.pieces ? Number(payload.pieces) : null;
        const { rows } = await sql(
          `SELECT player_name, pieces, time_ms, moves, mode, created_at
             FROM results ${p ? 'WHERE pieces = ?' : ''}
            ORDER BY time_ms ASC LIMIT 20`,
          p ? [p] : []
        );
        return Response.json({ rows });
      }

      case 'createRoom': {
        const { code, pieces, image, order_json, host_name } = payload;
        await sql(
          `INSERT INTO rooms (code, pieces, image, order_json, host_name, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'waiting', ?)`,
          [code, Number(pieces), image, order_json, String(host_name).slice(0, 30), Date.now()]
        );
        return Response.json({ ok: true });
      }

      case 'getGuest': {
        const { rows } = await sql('SELECT guest_name FROM rooms WHERE code = ?', [payload.code]);
        return Response.json({ guest_name: rows[0]?.guest_name || null });
      }

      case 'startRoom': {
        await sql(`UPDATE rooms SET status = 'playing', started_at = ? WHERE code = ?`, [payload.started_at, payload.code]);
        return Response.json({ ok: true });
      }

      case 'joinRoom': {
        const { code, guest_name } = payload;
        const { rows } = await sql(
          `SELECT pieces, image, order_json, host_name, guest_name, status FROM rooms WHERE code = ?`,
          [code]
        );
        const r = rows[0];
        if (!r) return Response.json({ error: 'ไม่พบห้องรหัสนี้' }, { status: 404 });
        if (r.guest_name || r.status !== 'waiting') {
          return Response.json({ error: 'ห้องนี้เต็มหรือเริ่มแข่งไปแล้ว' }, { status: 400 });
        }
        const upd = await sql(
          'UPDATE rooms SET guest_name = ? WHERE code = ? AND guest_name IS NULL',
          [String(guest_name).slice(0, 30), code]
        );
        if (!upd.affected) return Response.json({ error: 'มีคนเข้าห้องนี้ไปก่อนแล้ว' }, { status: 400 });
        return Response.json({ room: r });
      }

      case 'getRoomStatus': {
        const { rows } = await sql('SELECT status, started_at FROM rooms WHERE code = ?', [payload.code]);
        return Response.json({ status: rows[0]?.status, started_at: rows[0]?.started_at });
      }

      case 'updateProgress': {
        const { role, code, progress } = payload;
        if (role !== 'host' && role !== 'guest') return Response.json({ error: 'Invalid role' }, { status: 400 });
        await sql(`UPDATE rooms SET ${role}_progress = ? WHERE code = ?`, [Number(progress), code]);
        return Response.json({ ok: true });
      }

      case 'getOppStatus': {
        const { oppRole, code } = payload;
        if (oppRole !== 'host' && oppRole !== 'guest') return Response.json({ error: 'Invalid role' }, { status: 400 });
        const { rows } = await sql(`SELECT ${oppRole}_progress AS p, ${oppRole}_time AS t FROM rooms WHERE code = ?`, [code]);
        return Response.json({ data: rows[0] || null });
      }

      case 'finishRoom': {
        const { role, code, time_ms } = payload;
        if (role !== 'host' && role !== 'guest') return Response.json({ error: 'Invalid role' }, { status: 400 });
        if (time_ms < 0) {
          await sql(`UPDATE rooms SET ${role}_time = -1 WHERE code = ?`, [code]);
        } else {
          await sql(`UPDATE rooms SET ${role}_time = ?, ${role}_progress = 100 WHERE code = ?`, [Math.round(time_ms), code]);
        }
        return Response.json({ ok: true });
      }

      default:
        return Response.json({ error: 'Unknown action' }, { status: 400 });
    }
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
};