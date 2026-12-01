import { sql } from '../db/index.js';
import { markPushPending } from './webPush.js';

/**
 * กระดิ่งแจ้งเตือนในแอปของพนักงานภาคสนาม (ผู้ใช้ขอ 9 พ.ย. 2569) — คู่ขนานกับ LINE @kinjobs ไม่ได้แทน
 *   visits_added    กะใหม่ที่เพิ่งถูกลงให้ (หรือถูกย้ายกะของคนอื่นมาให้)
 *   visit_moved     กะถูกเลื่อนวัน/เวลา
 *   visit_cancelled กะถูกยกเลิก/ลบ
 *   visit_removed   กะถูกย้ายไปให้คนอื่น
 *   remind_day      เตือนวันก่อนนัด (ตั้งแต่ 08:00) · remind_3h เตือน 3 ชม. ก่อนเวลาเริ่ม
 *
 * เก็บเป็นข้อมูล (payload) ไม่ใช่ข้อความสำเร็จรูป — หน้าเว็บเป็นคนเขียนข้อความเอง จะแก้ถ้อยคำได้โดยไม่ต้องย้อนแก้แถวเก่า
 * ไม่มีเงิน/ข้อมูลสุขภาพในนี้ — ชื่อผู้รับบริการ วันและเวลานัดเท่านั้น (เท่าที่พนักงานเห็นในตารางของตัวเองอยู่แล้ว)
 *
 * การเตือนก่อนนัด: สร้างตอนพนักงานเปิดแอป/ดึงรายการ (materializeReminders)
 * + cron 15 นาทีของระบบแชทสร้างของทุกคนด้วย เพื่อส่งแจ้งเตือนบนมือถือ (notify/webPush.js · 20 พ.ย. 2569)
 * แจ้งเตือนในแอปมีความหมายเฉพาะตอนเปิดแอปอยู่แล้ว — dedupe_key กันสร้างซ้ำ
 */
let ready = null;
export const ensureStaffInbox = () =>
  (ready ??= (async () => {
    await sql.run(`CREATE TABLE IF NOT EXISTS staff_notifications (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      employee_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      case_id TEXT,
      visit_id INTEGER,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      dedupe_key TEXT UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      read_at TIMESTAMPTZ
    )`);
    await sql.run(`CREATE INDEX IF NOT EXISTS idx_staff_notifications_inbox
      ON staff_notifications (employee_id, created_at DESC)`);
    // แจ้งเตือนบนมือถือ (notify/webPush.js · 20 พ.ย. 2569) — ใช้ตารางนี้เป็นคิวส่ง push · NULL = ยังไม่ส่ง
    await sql.run('ALTER TABLE staff_notifications ADD COLUMN IF NOT EXISTS pushed_at TIMESTAMPTZ');
    await sql.run(`CREATE INDEX IF NOT EXISTS idx_staff_notifications_unpushed
      ON staff_notifications (created_at) WHERE pushed_at IS NULL`);
  })().catch((err) => { ready = null; throw err; }));

/* พนักงานของพาร์ทเนอร์ (ไม่ใช่หัวหน้า) ไม่ได้เข้าระบบแล้ว (27 พ.ย. 2569) — ไม่สร้างแจ้งเตือนในแอปให้ ไม่มีใครเปิดอ่าน
   หัวหน้าพาร์ทเนอร์ยังได้ partner_job ตามเดิม · เงื่อนไขเดียวกับ isPartnerStaff (lib/auth.js) */
const NOT_PARTNER_STAFF = (col) => `NOT EXISTS (SELECT 1 FROM employees pe
  WHERE pe.employee_id = ${col} AND pe.partner_id IS NOT NULL AND pe.position <> 'partner_lead')`;

/** db = sql หรือ tx — ต้องเรียก ensureStaffInbox() ก่อนเปิด transaction (DDL ใน tx ที่ล็อกแถวอยู่เสี่ยงค้าง) */
async function push(db, { employeeId, kind, caseId = null, visitId = null, payload, key = null }) {
  if (!employeeId) return;
  const added = await db.run(
    `INSERT INTO staff_notifications (employee_id, kind, case_id, visit_id, payload, dedupe_key)
     SELECT :employeeId, :kind, :caseId, :visitId, :payload::jsonb, :key
     WHERE ${NOT_PARTNER_STAFF('CAST(:employeeId AS text)')}
     ON CONFLICT (dedupe_key) DO NOTHING`,
    { employeeId, kind, caseId, visitId, payload: JSON.stringify(payload), key },
  );
  if (added) markPushPending(); // ส่ง push ก่อนตอบคำขอนี้ (หลัง transaction commit) — notify/webPush.js
}

const clientOf = async (db, caseId) =>
  (await db.one('SELECT client_name FROM cases WHERE case_id = :id', { id: caseId }))?.client_name ?? null;

/** กะใหม่ของแต่ละคน (จาก caseEvents.onVisitsAdded — กรองกะย้อนหลัง/กะที่ยังไม่มีคนรับออกแล้ว) — คนละหนึ่งแจ้งเตือน */
export async function inboxVisitsAdded(caseId, employeeId, visits) {
  if (!visits.length) return;
  await ensureStaffInbox();
  const sorted = [...visits].sort((a, b) =>
    `${a.visit_date} ${a.planned_start ?? ''}`.localeCompare(`${b.visit_date} ${b.planned_start ?? ''}`));
  const first = sorted[0];
  const ids = visits.map((v) => v.visit_id);
  await push(sql, {
    employeeId, kind: 'visits_added', caseId, visitId: first.visit_id,
    key: `added:${caseId}:${employeeId}:${Math.min(...ids)}-${Math.max(...ids)}`,
    payload: {
      client: await clientOf(sql, caseId),
      total: visits.length,
      date: first.visit_date, start: first.planned_start ?? null,
      last_date: sorted[sorted.length - 1].visit_date,
    },
  });
}

/**
 * เรียกจาก recordVisitChange (ใน transaction เดียวกับการแก้กะ) — row = แถวที่จดลง visit_change_outbox
 * กติกาเดียวกับ LINE: นัดที่อยู่ในอดีตทั้งเก่าและใหม่ไม่ถึงตรงนี้ (recordVisitChange ข้ามไปแล้ว)
 */
export async function inboxVisitChange(tx, row) {
  const client = await clientOf(tx, row.case_id);
  const base = { caseId: row.case_id, visitId: row.visit_id };
  const old = { client, date: row.old_date, start: row.old_start };
  const fresh = { client, date: row.new_date, start: row.new_start };
  const sameStaff = row.old_assignee === row.new_assignee;

  if (row.kind === 'cancelled') {
    await push(tx, { ...base, employeeId: row.old_assignee, kind: 'visit_cancelled', payload: { ...old, reason: row.reason ?? null } });
    return;
  }
  if (sameStaff) {
    // เลื่อนวัน/เวลา คนเดิม
    await push(tx, {
      ...base, employeeId: row.new_assignee, kind: 'visit_moved',
      payload: { client, old_date: row.old_date, old_start: row.old_start, date: row.new_date, start: row.new_start },
    });
    return;
  }
  // เปลี่ยนคน (จะเลื่อนวันด้วยหรือไม่ก็ตาม): คนเก่าเสียกะนี้ไป · คนใหม่ได้กะใหม่
  await push(tx, { ...base, employeeId: row.old_assignee, kind: 'visit_removed', payload: old });
  await push(tx, { ...base, employeeId: row.new_assignee, kind: 'visits_added', payload: { ...fresh, total: 1, last_date: row.new_date } });
}

/** ลืมลงรายงาน (visitReminders.js claimDueReportReminders · 30 พ.ย. 2569) — กดแล้วเปิดฟอร์มรายงานของนัดนั้น */
export async function inboxReportMissing(r) {
  await push(sql, {
    employeeId: r.employee_id, kind: 'report_missing', caseId: r.case_id, visitId: r.visit_id,
    key: `report-missing:${r.visit_id}:${r.employee_id}`,
    payload: { client: r.client_name, date: r.visit_date, start: r.planned_start ?? null, visit_no: r.visit_no ?? null },
  });
}

/** เวลาที่นักกายภาพเสนอถูก "ไม่อนุมัติ" (cases/proposals.js · 30 พ.ย. 2569) — ยืนยันแล้วได้ visits_added ตามปกติอยู่แล้ว */
export async function inboxProposalRejected(p, client) {
  await ensureStaffInbox();
  await push(sql, {
    employeeId: p.employee_id, kind: 'proposal_rejected', caseId: p.case_id,
    key: `proposal-rejected:${p.proposal_id}`,
    payload: { client: client ?? null, date: p.visit_date, start: p.planned_start, end: p.planned_end, reason: p.reject_reason ?? null },
  });
}

/**
 * งานใหม่ที่ KIN ส่งให้พาร์ทเนอร์ (partners/repo.js · 21 พ.ย. 2569) — หัวหน้าพาร์ทเนอร์ทุกคนของบริษัทนั้นได้หนึ่งแจ้งเตือน
 * db = transaction ของการส่ง (ensureStaffInbox ก่อนเปิด tx) · ส่ง push ก่อนตอบคำขอ (markPushPending ใน push)
 */
export async function inboxPartnerJob(db, leadIds, { caseId, visitId, client, date, start, total = 1, lastDate = null }) {
  for (const id of leadIds) {
    await push(db, {
      employeeId: id, kind: 'partner_job', caseId, visitId,
      key: `partner-job:${visitId}:${id}:${Date.now()}`,
      // total > 1 = ลงนัดหลายวันแล้วส่งพร้อมกัน — แจ้งครั้งเดียว ไม่ใช่วันละแจ้ง
      payload: { client, date, start: start ?? null, total, last_date: lastDate ?? date },
    });
  }
}

/* เงื่อนไขเดียวกับการเตือนทาง LINE (visitReminders.js) — กะที่ยังต้องไปจริง ยังไม่เช็คอิน เคสยังเดิน */
const START_AT = `((v.visit_date || ' ' || COALESCE(v.planned_start, '08:00'))::timestamp AT TIME ZONE 'Asia/Bangkok')`;
const DAY_AT = `(((v.visit_date)::date - 1 + time '08:00') AT TIME ZONE 'Asia/Bangkok')`;
const DUE_BASE = `(CAST(:me AS text) IS NULL OR v.assigned_to = :me) AND v.assigned_to IS NOT NULL AND v.status = 'scheduled' AND v.check_in_at IS NULL
  AND ${NOT_PARTNER_STAFF('v.assigned_to')}
  AND c.status IN ('unassigned', 'assigned', 'in_progress') AND ${START_AT} > now()
  AND v.visit_date BETWEEN to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD')
                       AND to_char((now() AT TIME ZONE 'Asia/Bangkok') + interval '2 days', 'YYYY-MM-DD')`;

/**
 * สร้างแจ้งเตือนก่อนนัดที่ถึงเวลาแล้วของพนักงานคนนี้ · กุญแจผูกวัน+เวลานัด → เลื่อนนัดแล้วได้เตือนใหม่ตามนัดใหม่
 * กุญแจผูกตัวพนักงานด้วย (ตรวจ 11 พ.ย. 2569) — เดิมกุญแจมีแค่กะ+วัน คนเดิมได้เตือนไปแล้ว ย้ายกะให้คนใหม่
 * คนใหม่จะไม่ได้เตือนเลย (ชนกุญแจเดิม) · NOT EXISTS กันคนเดิมได้ซ้ำจากแถวที่สร้างด้วยกุญแจรูปแบบเก่า
 */
/* me = null → ทุกคน (cron 15 นาที · ส่ง push) · me = คนที่เปิดแอปอยู่ → เห็นในกระดิ่งแล้ว จดว่าส่งแล้ว ไม่เด้งซ้ำทีหลัง */
export async function materializeReminders(me = null) {
  const pushed = me ? 'now()' : 'NULL';
  const payload = `jsonb_build_object('client', c.client_name, 'date', v.visit_date, 'start', v.planned_start, 'end', v.planned_end)`;
  const legacy = (kind, key) => `NOT EXISTS (SELECT 1 FROM staff_notifications o
    WHERE o.employee_id = v.assigned_to AND o.kind = '${kind}' AND o.dedupe_key = ${key})`;
  const dayKey = `'remind-day:' || v.visit_id || ':' || v.visit_date`;
  const threeKey = `'remind-3h:' || v.visit_id || ':' || v.visit_date || ':' || v.planned_start`;
  // วันก่อนนัด — ยังห่างนัดเกิน 3 ชม. (ใกล้กว่านั้นรอบ 3 ชม. แจ้งแทน ไม่ซ้อนสองอัน)
  await sql.run(
    `INSERT INTO staff_notifications (employee_id, kind, case_id, visit_id, payload, dedupe_key, pushed_at)
     SELECT v.assigned_to, 'remind_day', v.case_id, v.visit_id, ${payload},
            ${dayKey} || ':' || v.assigned_to, ${pushed}
     FROM case_visits v JOIN cases c ON c.case_id = v.case_id
     WHERE ${DUE_BASE} AND now() >= ${DAY_AT} AND now() < ${START_AT} - interval '3 hours'
       AND ${legacy('remind_day', dayKey)}
     ON CONFLICT (dedupe_key) DO NOTHING`,
    { me },
  );
  await sql.run(
    `INSERT INTO staff_notifications (employee_id, kind, case_id, visit_id, payload, dedupe_key, pushed_at)
     SELECT v.assigned_to, 'remind_3h', v.case_id, v.visit_id, ${payload},
            ${threeKey} || ':' || v.assigned_to, ${pushed}
     FROM case_visits v JOIN cases c ON c.case_id = v.case_id
     WHERE ${DUE_BASE} AND v.planned_start IS NOT NULL AND now() >= ${START_AT} - interval '3 hours'
       AND ${legacy('remind_3h', threeKey)}
     ON CONFLICT (dedupe_key) DO NOTHING`,
    { me },
  );
}

/** รายการล่าสุด 30 วัน (สูงสุด 40) + จำนวนที่ยังไม่อ่าน · ของเก่ากว่า 60 วันลบทิ้งไปด้วย */
export async function listInbox(me) {
  await ensureStaffInbox();
  await materializeReminders(me);
  await sql.run(`DELETE FROM staff_notifications WHERE employee_id = :me AND created_at < now() - interval '60 days'`, { me });
  const items = await sql.all(
    `SELECT id, kind, case_id, visit_id, payload, created_at, read_at
     FROM staff_notifications
     WHERE employee_id = :me AND created_at > now() - interval '30 days'
     ORDER BY created_at DESC, id DESC LIMIT 40`,
    { me },
  );
  const { unread } = await sql.one(
    `SELECT count(*)::int AS unread FROM staff_notifications
     WHERE employee_id = :me AND read_at IS NULL AND created_at > now() - interval '30 days'`,
    { me },
  );
  return { items, unread };
}

/** ids ว่าง/ไม่ส่ง = อ่านทั้งหมด · แตะได้เฉพาะแถวของตัวเอง */
export async function markRead(me, ids = null) {
  await ensureStaffInbox();
  const list = Array.isArray(ids) ? ids.map(Number).filter(Number.isInteger) : null;
  if (list && !list.length) return 0;
  return sql.run(
    `UPDATE staff_notifications SET read_at = now()
     WHERE employee_id = :me AND read_at IS NULL ${list ? 'AND id = ANY(:ids::bigint[])' : ''}`,
    { me, ids: list ? `{${list.join(',')}}` : null },
  );
}
