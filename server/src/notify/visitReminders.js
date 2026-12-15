import { sql } from '../db/index.js';
import { ensureFamilyTable } from '../lib/family.js';
import { ensureCustomerLineColumns } from '../lib/customerLine.js';
import { ensureStaffInbox, inboxVisitChange, inboxReportMissing } from './staffInbox.js';

/**
 * เตือนนัดทาง LINE @kinjobs ให้พนักงานที่ถูกลงกะ (ดร.ธงชัย 26 ต.ค. 2569)
 *   - รอบ "day": วันก่อนนัด 08:00 น.
 *   - รอบ "3h":  3 ชั่วโมงก่อนเวลานัด (เฉพาะกะที่ระบุเวลาเริ่ม)
 *
 * ระบบนี้ไม่ส่ง LINE เอง — chat.kinorigin.com (cron ทุก 15 นาที) ยิงมาที่ /api/integration/visits/reminders
 * แล้วรับรายการไปส่งเอง (ทางเดียวกับใบแจ้งหนี้ invoices/share.js)
 * เข้าคิวรายผู้รับ แล้ว claim ด้วย lease + ack หลังส่งจริง — cron ซ้อนไม่หยิบแถวเดียวกัน
 * ย้ายวัน/เวลา/คนของกะ = ล้างตราเตือน (cases/repo.js updateVisit) จึงเตือนใหม่ตามนัดใหม่
 */
let ready = null;
export const ensureVisitReminderColumns = () =>
  // remind_family_3h_at = ญาติรอบ 3 ชม. ก่อนนัด (เข้าคิว case_event_outbox ดู notify/caseEvents.js)
  // remind_report_at = เตือนลืมลงรายงานแล้ว (claimDueReportReminders · 30 พ.ย. 2569) — เตือนครั้งเดียวต่อกะ
  (ready ??= ['remind_day_at TEXT', 'remind_3h_at TEXT', 'remind_family_at TEXT', 'remind_family_3h_at TEXT', 'remind_report_at TEXT']
    .reduce((p, col) => p.then(() => sql.run(`ALTER TABLE case_visits ADD COLUMN IF NOT EXISTS ${col}`)), Promise.resolve())
    .catch((err) => {
      ready = null;
      throw err;
    }));

let outboxReady = null;
export const ensureVisitNotificationOutbox = () =>
  (outboxReady ??= (async () => {
    await sql.run(`CREATE TABLE IF NOT EXISTS visit_notification_outbox (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      dedupe_key TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL,
      recipient_line_user_id TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      visit_id INTEGER,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      attempts INTEGER NOT NULL DEFAULT 0,
      claimed_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      error TEXT
    )`);
    await sql.run(`CREATE INDEX IF NOT EXISTS idx_visit_notification_pending
      ON visit_notification_outbox(created_at)
      WHERE sent_at IS NULL AND attempts < 3`);
  })().catch((err) => { outboxReady = null; throw err; }));

async function queueVisitNotification({ key, channel, recipient, eventKind, visitId, payload }) {
  if (!recipient) return;
  await ensureVisitNotificationOutbox();
  await sql.run(
    `INSERT INTO visit_notification_outbox
       (dedupe_key, channel, recipient_line_user_id, event_kind, visit_id, payload)
     VALUES (:key, :channel, :recipient, :eventKind, :visitId, :payload::jsonb)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    { key, channel, recipient, eventKind, visitId, payload: JSON.stringify(payload) },
  );
}

/** lease 10 นาที + เพิ่ม attempts ตอน claim; แต่ละผู้รับเป็นคนละแถว
 *  ส่งไม่ผ่านแล้วเว้นช่วงห่างขึ้นเรื่อย ๆ 10 → 20 → 40 → 80 → 160 นาที (ตรวจ Codex 30 ต.ค. 2569 ข้อ 11)
 *  เดิมคืนคิวทันทีและยอมแค่ 3 ครั้ง — LINE ตอบ 429 ช่วงสั้น ๆ ก็เผาครบ 3 รอบติดกัน แล้วการเตือนนัดหายถาวร */
export async function claimVisitNotificationOutbox(limit = 120) {
  await ensureVisitNotificationOutbox();
  await skipStaleReminders();
  return sql.all(
    `UPDATE visit_notification_outbox o
        SET claimed_at = now(), attempts = attempts + 1
       FROM (
         SELECT id FROM visit_notification_outbox
          WHERE sent_at IS NULL AND attempts < 5
            AND (claimed_at IS NULL
                 OR claimed_at < now() - interval '10 minutes' * power(2, GREATEST(attempts - 1, 0)))
          ORDER BY created_at, id
          LIMIT :limit FOR UPDATE SKIP LOCKED
       ) q
      WHERE o.id = q.id
      RETURNING o.id, o.channel, o.recipient_line_user_id, o.event_kind, o.visit_id, o.payload, o.attempts`,
    { limit },
  );
}

/**
 * ตัดข้อความเตือนที่ "เก่าแล้ว" ทิ้งก่อนส่ง (ดร.ธงชัย 2 พ.ย. 2569 สั่งแก้ข้อ 2 จากผลตรวจระบบนัด)
 * ข้อความถูกแช่แข็งตอนเข้าคิว — ส่งรอบแรกไม่ผ่าน (เช่น LINE 429) แล้วระหว่างรอส่งซ้ำนัดถูกยกเลิก/ลบ/ย้ายวัน/เช็คอินไปแล้ว
 * หรือเลยเวลานัดไปแล้ว ของเดิมยังส่ง "พรุ่งนี้มีนัด" ตามไปอีก · เทียบวัน+เวลาในข้อความกับนัดตัวจริงตอนนี้ ไม่ตรง = ข้าม
 * ข้าม = attempts 99 + error ขึ้นต้น "ข้าม:" (ไม่ใช่ความล้มเหลว — สรุปส่งพลาดใน failedVisitNotifications ไม่นับ)
 * ข้อความแจ้งเลื่อน/ยกเลิก/ลบ ไม่ตรวจตรงนี้ — นัดที่ถูกลบไม่มีแถวให้เทียบแล้ว และการแจ้งรอบใหม่เข้าคิวแยกเองอยู่แล้ว
 */
export const SKIPPED_PREFIX = 'ข้าม:';
async function skipStaleReminders() {
  await sql.run(
    `UPDATE visit_notification_outbox o
        SET attempts = 99, claimed_at = now(), error = '${SKIPPED_PREFIX} ลงรายงานแล้ว/กะถูกยกเลิก'
      WHERE o.sent_at IS NULL AND o.attempts < 5 AND o.event_kind = 'report_missing'
        AND (EXISTS (SELECT 1 FROM case_reports r WHERE r.visit_id = o.visit_id)
             OR NOT EXISTS (SELECT 1 FROM case_visits v WHERE v.visit_id = o.visit_id AND v.status <> 'cancelled'))`,
  );
  await sql.run(
    `UPDATE visit_notification_outbox o
        SET attempts = 99, claimed_at = now(), error = '${SKIPPED_PREFIX} นัดเปลี่ยน/ยกเลิก/ลบ/เช็คอิน หรือเลยเวลานัดแล้ว'
      WHERE o.sent_at IS NULL AND o.attempts < 5 AND o.event_kind IN ('day', '3h', 'family')
        AND NOT EXISTS (
          SELECT 1 FROM case_visits v
           WHERE v.visit_id = o.visit_id AND v.status = 'scheduled' AND v.check_in_at IS NULL
             AND v.visit_date = o.payload->'data'->>'visit_date'
             AND COALESCE(v.planned_start, '') = COALESCE(o.payload->'data'->>'planned_start', '')
             /* เตือนพนักงาน: ต้องยังเป็นคนเดิม — ถูกย้ายกะระหว่างรอส่งซ้ำแล้วคนเก่ายังได้ที่อยู่/แผนที่ไป */
             AND (o.event_kind = 'family' OR v.assigned_to IS NOT DISTINCT FROM o.payload->'data'->>'employee_id')
             AND ${START_AT} > now())`
  );
}

/**
 * ข้อความเตือน/แจ้งเลื่อนที่ส่งไม่สำเร็จจนหมดรอบ (5 ครั้ง) ใน `hours` ชั่วโมงล่าสุด — ขึ้นสรุปประจำวันของสำนักงาน
 * (ดร.ธงชัย 2 พ.ย. 2569 ข้อ 3: เดิมพลาดแล้วเงียบ ไม่มีใครรู้ว่าโควตา LINE หมดหรือโทเคนหมดอายุ) · ไม่นับแถวที่ "ข้าม:" ตั้งใจข้าม
 */
export async function failedVisitNotifications(hours = 24) {
  await ensureVisitNotificationOutbox();
  return sql.all(
    `SELECT o.channel, o.event_kind, o.visit_id, o.payload->'data'->>'visit_date' AS visit_date,
            COALESCE(o.payload->'data'->>'client_name', '') AS client_name, left(COALESCE(o.error, ''), 160) AS error
       FROM visit_notification_outbox o
      WHERE o.sent_at IS NULL AND o.attempts >= 5 AND o.attempts < 99
        AND COALESCE(o.error, '') NOT LIKE '${SKIPPED_PREFIX}%'
        AND o.created_at > now() - make_interval(hours => :hours)
      ORDER BY o.created_at DESC LIMIT 50`,
    { hours },
  );
}

export async function ackVisitNotificationOutbox(results) {
  await ensureVisitNotificationOutbox();
  let acked = 0;
  for (const r of Array.isArray(results) ? results.slice(0, 200) : []) {
    const id = Number(r?.id);
    if (!Number.isSafeInteger(id)) continue;
    if (r.ok === true) {
      const row = await sql.one(
        `UPDATE visit_notification_outbox SET sent_at = now(), claimed_at = NULL, error = NULL
          WHERE id = :id AND sent_at IS NULL
          RETURNING visit_id, event_kind, payload->'data'->>'visit_date' AS vd, payload->'data'->>'planned_start' AS ps`,
        { id },
      );
      // ประทับตราเฉพาะเมื่อข้อความพูดถึงนัดวัน-เวลาปัจจุบันของกะ — ข้อความของนัดเดิมที่ส่งช้า
      // ต้องไม่ไปบังการเตือนของวันนัดใหม่ (ผลตรวจ 2 พ.ย. 2569 ข้อ 3)
      if (row?.visit_id && ['day', '3h', 'family'].includes(row.event_kind)) {
        const col = row.event_kind === 'day' ? 'remind_day_at' : row.event_kind === '3h' ? 'remind_3h_at' : 'remind_family_at';
        await sql.run(
          `UPDATE case_visits SET ${col} = ${NOW_TEXT}
            WHERE visit_id = :visitId AND visit_date = :vd AND COALESCE(planned_start, '') = COALESCE(:ps, '')`,
          { visitId: row.visit_id, vd: row.vd, ps: row.ps },
        );
      }
      if (row) acked++;
    } else {
      acked += await sql.run(
        `UPDATE visit_notification_outbox
            SET claimed_at = now(), error = left(:error, 1000)
          WHERE id = :id AND sent_at IS NULL`,
        { id, error: String(r?.error || 'ส่งไม่สำเร็จ') },
      );
    }
  }
  return acked;
}

const NOW_TEXT = `to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')`;
// เวลาเริ่มนัดเป็น timestamptz — ไม่ระบุเวลา ถือว่า 08:00 (ใช้กับรอบ day เท่านั้น)
export const START_AT = `((v.visit_date || ' ' || COALESCE(v.planned_start, '08:00'))::timestamp AT TIME ZONE 'Asia/Bangkok')`;
const DAY_AT = `(((v.visit_date)::date - 1 + time '08:00') AT TIME ZONE 'Asia/Bangkok')`;

/** กะที่ยังต้องไปจริง — นัดอยู่ เคสยังเดิน คนไปผูก LINE แล้ว ยังไม่ได้เช็คอิน
 *  คนที่ลาออก/ถูกพักงานไม่ได้เตือน (ตรวจ 13 พ.ย. 2569) — เข้าระบบมาเช็คอินไม่ได้แล้ว และข้อความมีที่อยู่/แผนที่บ้านลูกค้า */
const ELIGIBLE = `v.status = 'scheduled' AND v.check_in_at IS NULL
  AND c.status IN ('unassigned', 'assigned', 'in_progress')
  AND e.line_user_id IS NOT NULL AND e.status NOT IN ('resigned', 'suspended') AND ${START_AT} > now()`;

async function claim(kind) {
  const col = kind === 'day' ? 'remind_day_at' : 'remind_3h_at';
  const due =
    kind === 'day'
      ? // ถึง 08:00 ของวันก่อนนัดแล้ว และยังห่างนัดเกิน 3 ชม. (ใกล้กว่านั้นรอบ 3h ทำหน้าที่แทน ไม่ส่งสองข้อความติดกัน)
        `now() >= ${DAY_AT} AND now() < ${START_AT} - interval '3 hours'`
      : `v.planned_start IS NOT NULL AND now() >= ${START_AT} - interval '3 hours'`;
  return sql.all(
    `SELECT v.visit_id
     FROM case_visits v, cases c, employees e
     WHERE c.case_id = v.case_id AND e.employee_id = v.assigned_to
       AND v.${col} IS NULL AND ${ELIGIBLE} AND ${due}
       -- ส่งไม่สำเร็จครบ 5 รอบไปแล้ว (ตราไม่ถูกประทับ) ไม่ต้องเลือกซ้ำ — ไม่งั้นกินที่ LIMIT จนนัดใหม่ไม่ได้รับการเตือน
       AND NOT EXISTS (SELECT 1 FROM visit_notification_outbox d
                        WHERE d.visit_id = v.visit_id AND d.event_kind = '${kind}' AND d.sent_at IS NULL AND d.attempts >= 5
                          AND d.payload->'data'->>'visit_date' = v.visit_date
                          AND COALESCE(d.payload->'data'->>'planned_start', '') = COALESCE(v.planned_start, ''))
       AND v.visit_id IN (
         SELECT v2.visit_id FROM case_visits v2
         WHERE v2.status = 'scheduled' AND v2.visit_date BETWEEN to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD')
                                                           AND to_char((now() AT TIME ZONE 'Asia/Bangkok') + interval '2 days', 'YYYY-MM-DD')
       )
     ORDER BY v.visit_id LIMIT 120`,
  );
}

/**
 * จองรายการที่ถึงเวลาเตือน แล้วคืนรายละเอียดสำหรับเขียนข้อความ
 * ครั้งที่ = ลำดับของกะนี้ในบรรดากะที่ไม่ยกเลิกของเคส (นับตามวัน-เวลา) + ครั้งที่ใช้ไปก่อนเข้าระบบ (กายภาพกลางทาง)
 * total = จำนวนครั้งในแพ็กกายภาพ × จำนวนแพ็ก (เคส Homecare = null) · อ่านผ่าน to_jsonb เพราะคอลัมน์สร้างแบบ lazy
 */
export async function claimDueVisitReminders() {
  await ensureVisitReminderColumns();
  await ensureVisitNotificationOutbox(); // claim() อ้างตารางนี้ (ตัดนัดที่ส่งไม่สำเร็จถาวรออก)
  const out = [];
  for (const kind of ['day', '3h']) {
    const ids = (await claim(kind)).map((r) => r.visit_id);
    if (!ids.length) continue;
    const slots = ids.map((_, i) => `:v${i}`).join(', ');
    const params = Object.fromEntries(ids.map((id, i) => [`v${i}`, id]));
    const rows = await sql.all(
      `SELECT v.visit_id, v.case_id, v.visit_date, v.planned_start, v.planned_end,
              c.client_name, c.address, c.geo_lat, c.geo_lng, c.service_kind,
              pp.sessions * COALESCE((to_jsonb(c) ->> 'pkg_quantity')::int, 1) AS package_sessions,
              (SELECT COUNT(*) FROM case_visits o
                WHERE o.case_id = v.case_id AND o.status <> 'cancelled'
                  AND (o.visit_date, COALESCE(o.planned_start, ''), o.visit_id)
                      <= (v.visit_date, COALESCE(v.planned_start, ''), v.visit_id))::int
                + CASE WHEN c.physio_package_id IS NOT NULL THEN COALESCE((to_jsonb(c) ->> 'carried_used')::int, 0) ELSE 0 END AS session_no,
              e.line_user_id, e.employee_id, COALESCE(NULLIF(e.nickname, ''), e.first_name) AS employee_name
       FROM case_visits v
       JOIN cases c ON c.case_id = v.case_id
       JOIN employees e ON e.employee_id = v.assigned_to
       LEFT JOIN physio_packages pp ON pp.physio_package_id = c.physio_package_id
       WHERE v.visit_id IN (${slots})`,
      params,
    );
    for (const r of rows) {
      const item = { kind, ...r };
      out.push(item);
      await queueVisitNotification({
        key: `reminder:${kind}:${r.visit_id}:${r.visit_date}:${r.planned_start ?? ''}:${r.line_user_id}`,
        channel: 'staff', recipient: r.line_user_id, eventKind: kind, visitId: r.visit_id,
        payload: { type: 'staff_reminder', data: item },
      });
    }
  }
  return out;
}

/**
 * เตือนพนักงานที่ลืมลงรายงาน (ผู้ใช้ขอ 30 พ.ย. 2569) — LINE @kinjobs + กระดิ่งในแอป
 *   ไปจริงแล้ว (เช็คอิน+เช็คเอาท์) แต่ยังไม่มีรายงานของกะนั้น → เตือน 18:00 ของวันนัด
 *   กะที่เช็คเอาท์หลัง 18:00 (กะเย็น/กะดึก) รอให้ครบ 1 ชม. หลังเช็คเอาท์ก่อน ไม่เตือนทันทีที่กดออก
 *   เตือนครั้งเดียวต่อกะ (remind_report_at) · ทั้งกายภาพและ Homecare · ไม่รวมกะพาร์ทเนอร์ (หัวหน้าบริษัทลงรายงานเอง)
 *   ไม่เตือนย้อนหลัง: เฉพาะกะตั้งแต่วันเปิดใช้ และไม่เก่ากว่าเมื่อวาน (cron ล่มทั้งวันก็ไม่ไล่เตือนของเก่า)
 *   เคสที่ปิด/ยกเลิกแล้วลงรายงานย้อนหลังไม่ได้ จึงไม่เตือน · คนที่ลาออก/พักงาน/พนักงานพาร์ทเนอร์ไม่เตือน
 * ผู้รับ = คนที่เช็คอินจริง (checked_in_by) · ยังไม่ผูก LINE ก็ได้กระดิ่งในแอป
 * ปุ่มใน LINE พาไป data.path = หน้าเคสของฉันที่เปิดฟอร์มรายงานของนัดครั้งนั้นให้เลย (ผ่าน GET /api/auth/line?to=)
 */
export const REPORT_REMINDER_SINCE = '2026-11-30';
const REPORT_DUE_AT = `GREATEST(((v.visit_date || ' 18:00')::timestamp AT TIME ZONE 'Asia/Bangkok'), v.check_out_at + interval '1 hour')`;

/** ข้อความสำเร็จรูปถึงพนักงาน — ฝั่ง chat ใช้ data.staff_message ได้ตรง ๆ (data.staff_title = หัวข้อสั้น) */
export function reportMissingText(r) {
  const slot = `${dayTH(r.visit_date)}${r.planned_start ? ` ${r.planned_start}${r.planned_end ? `–${r.planned_end}` : ''} น.` : ''}`;
  return {
    title: 'ยังไม่ได้ลงรายงาน',
    message: [`📝 ยังไม่ได้ลงรายงานค่ะ`, `ผู้รับบริการ: ${r.client_name}`, `นัด: ${slot}${r.visit_no ? ` (ครั้งที่ ${r.visit_no})` : ''}`,
      '', 'กดปุ่ม "ลงรายงาน" เพื่อกรอกรายงานของครั้งนี้ได้เลยค่ะ 🙏'].join('\n'),
  };
}

/* since = วันแรกที่เตือน (ตั้งต้น = วันเปิดใช้) — เทสต์ส่งวันเก่ากว่าได้ ไม่ผูกกับวันที่รันเทสต์ */
export async function claimDueReportReminders({ since = REPORT_REMINDER_SINCE } = {}) {
  await ensureVisitReminderColumns();
  await ensureVisitNotificationOutbox();
  await ensureStaffInbox();
  const ids = (
    await sql.all(
      `UPDATE case_visits v
          SET remind_report_at = ${NOW_TEXT}
         FROM cases c, employees e
        WHERE c.case_id = v.case_id AND e.employee_id = v.checked_in_by
          AND v.remind_report_at IS NULL AND v.partner_id IS NULL AND v.status <> 'cancelled'
          AND v.check_in_at IS NOT NULL AND v.check_out_at IS NOT NULL
          AND c.status IN ('unassigned', 'assigned', 'in_progress')
          AND e.partner_id IS NULL AND e.status NOT IN ('resigned', 'suspended')
          AND v.visit_date >= :since
          AND v.visit_date >= to_char((now() AT TIME ZONE 'Asia/Bangkok') - interval '1 day', 'YYYY-MM-DD')
          AND now() >= ${REPORT_DUE_AT}
          AND NOT EXISTS (SELECT 1 FROM case_reports r WHERE r.visit_id = v.visit_id)
        RETURNING v.visit_id`,
      { since },
    )
  ).map((r) => r.visit_id);
  if (!ids.length) return [];
  try {
    return await queueReportReminders(ids);
  } catch (err) {
    // เข้าคิวพังกลางทาง = คืนตรา รอบหน้าหยิบใหม่ (dedupe_key กันแถวซ้ำอยู่แล้ว) — แบบเดียวกับญาติรอบ 3 ชม.
    await sql.run('UPDATE case_visits SET remind_report_at = NULL WHERE visit_id = ANY(:ids::int[])', { ids }).catch(() => {});
    throw err;
  }
}

async function queueReportReminders(ids) {
  const rows = await sql.all(
    `SELECT v.visit_id, v.case_id, v.visit_date, v.planned_start, v.planned_end, c.client_name, c.service_kind,
            to_char(v.check_in_at AT TIME ZONE 'Asia/Bangkok', 'HH24:MI') AS check_in_time,
            to_char(v.check_out_at AT TIME ZONE 'Asia/Bangkok', 'HH24:MI') AS check_out_time,
            -- ครั้งที่ = เกณฑ์เดียวกับหัวรายงาน (cases/repo.js REPORT_VISIT_NO): นับเฉพาะนัดที่ไปจริง + ใช้ไปก่อนเข้าระบบ
            (SELECT COUNT(*) FROM case_visits o
              WHERE o.case_id = v.case_id AND o.status <> 'cancelled' AND (o.check_in_at IS NOT NULL OR o.visit_id = v.visit_id)
                AND (o.visit_date, COALESCE(o.planned_start, ''), o.visit_id) <= (v.visit_date, COALESCE(v.planned_start, ''), v.visit_id))::int
              + CASE WHEN c.physio_package_id IS NOT NULL THEN COALESCE((to_jsonb(c) ->> 'carried_used')::int, 0) ELSE 0 END AS visit_no,
            e.employee_id, e.line_user_id, COALESCE(NULLIF(e.nickname, ''), e.first_name) AS employee_name
     FROM case_visits v
     JOIN cases c ON c.case_id = v.case_id
     JOIN employees e ON e.employee_id = v.checked_in_by
     WHERE v.visit_id = ANY(:ids::int[])`,
    { ids },
  );
  const out = [];
  for (const r of rows) {
    const text = reportMissingText(r);
    const data = {
      ...r, line_user_id: undefined,
      // หน้าเคสของฉัน + เปิดฟอร์มรายงานของนัดนี้ — ปุ่ม LINE ใช้เป็น ?to= ของ GET /api/auth/line (เข้าระบบอัตโนมัติ)
      path: `/my-cases?case=${encodeURIComponent(r.case_id)}&visit=${r.visit_id}`,
      staff_title: text.title,
      staff_message: text.message,
    };
    out.push(data);
    // กระดิ่งในแอป — ทุกคน (ไม่ผูก LINE ก็เห็น) · พังก็ไม่ขวาง LINE
    await inboxReportMissing(r).catch((err) => console.error('[staff-inbox] report-missing:', err?.message ?? err));
    if (!r.line_user_id) continue;
    await queueVisitNotification({
      key: `report-missing:${r.visit_id}:${r.line_user_id}`,
      channel: 'staff', recipient: r.line_user_id, eventKind: 'report_missing', visitId: r.visit_id,
      payload: { type: 'staff_report_missing', data, recipient: { employee_id: r.employee_id, name: r.employee_name, line_user_id: r.line_user_id } },
    });
  }
  return out;
}

/**
 * เตือนญาติ/ลูกค้าฝั่ง LINE Kin HomeCare วันก่อนนัด 08:00 ว่านักกายภาพจะไปถึงกี่โมง (ดร.ธงชัย 26 ต.ค. 2569)
 * เฉพาะเคสกายภาพ (เคส Homecare มีกะทุกวัน เตือนญาติทุกวัน = รบกวน) และนัดที่ระบุเวลาเริ่มแล้วเท่านั้น
 * ผู้รับ = ญาติที่ผูกเคสแล้ว (case_family_links ยอมรับแล้ว ยังไม่ถูกถอด) + ลูกค้าเจ้าของเคสที่ทักผ่าน LINE (customers.line_user_id)
 * ไม่มีผู้รับเลย = ไม่จอง — ถ้าญาติมาผูกทีหลังก่อนถึงนัด ยังได้รับการเตือน
 */
export const PHYSIO = `(c.physio_package_id IS NOT NULL OR c.service_kind = 'physio' OR c.case_type = 'physiotherapy')`;
export const FAMILY_IDS = `(SELECT array_agg(DISTINCT u) FROM (
    SELECT l.line_user_id AS u FROM case_family_links l
     WHERE l.case_id = c.case_id AND l.revoked_at IS NULL AND l.accepted_at IS NOT NULL AND l.line_user_id IS NOT NULL
    UNION
    SELECT cu.line_user_id FROM customers cu WHERE cu.customer_id = c.customer_id AND cu.line_user_id IS NOT NULL
  ) x)`;

export async function claimDueFamilyReminders() {
  await ensureVisitReminderColumns();
  await ensureFamilyTable();
  await ensureCustomerLineColumns();
  const ids = (
    await sql.all(
      `SELECT v.visit_id
       FROM case_visits v, cases c
       WHERE c.case_id = v.case_id AND v.remind_family_at IS NULL
         AND v.status = 'scheduled' AND v.check_in_at IS NULL AND v.planned_start IS NOT NULL
         AND c.status IN ('unassigned', 'assigned', 'in_progress') AND ${PHYSIO}
         AND now() >= ${DAY_AT} AND ${START_AT} > now()
         AND ${FAMILY_IDS} IS NOT NULL
         AND v.visit_date BETWEEN to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD')
                              AND to_char((now() AT TIME ZONE 'Asia/Bangkok') + interval '2 days', 'YYYY-MM-DD')
       ORDER BY v.visit_id LIMIT 120`,
    )
  ).map((r) => r.visit_id);
  if (!ids.length) return [];
  const slots = ids.map((_, i) => `:v${i}`).join(', ');
  const params = Object.fromEntries(ids.map((id, i) => [`v${i}`, id]));
  const rows = await sql.all(
    `SELECT 'family' AS kind, v.visit_id, v.case_id, v.visit_date, v.planned_start, v.planned_end,
            c.client_name, pp.sessions * COALESCE((to_jsonb(c) ->> 'pkg_quantity')::int, 1) AS package_sessions,
            (SELECT COUNT(*) FROM case_visits o
              WHERE o.case_id = v.case_id AND o.status <> 'cancelled'
                AND (o.visit_date, COALESCE(o.planned_start, ''), o.visit_id)
                    <= (v.visit_date, COALESCE(v.planned_start, ''), v.visit_id))::int
                + CASE WHEN c.physio_package_id IS NOT NULL THEN COALESCE((to_jsonb(c) ->> 'carried_used')::int, 0) ELSE 0 END AS session_no,
            COALESCE(NULLIF(e.nickname, ''), e.first_name) AS employee_name, e.position AS employee_position,
            ${FAMILY_IDS} AS recipients
     FROM case_visits v
     JOIN cases c ON c.case_id = v.case_id
     -- คนที่ลาออก/ถูกพักงานไม่ไปแล้ว — ไม่บอกชื่อเขาให้ญาติ (เหมือนกะที่ยังไม่มีคน) · ตรวจ 13 พ.ย. 2569
     LEFT JOIN employees e ON e.employee_id = v.assigned_to AND e.status NOT IN ('resigned', 'suspended')
     LEFT JOIN physio_packages pp ON pp.physio_package_id = c.physio_package_id
     WHERE v.visit_id IN (${slots})`,
    params,
  );
  for (const r of rows) {
    for (const uid of (r.recipients ?? []).slice(0, 6)) {
      await queueVisitNotification({
        key: `family-reminder:${r.visit_id}:${r.visit_date}:${r.planned_start ?? ''}:${uid}`,
        channel: 'family', recipient: uid, eventKind: 'family', visitId: r.visit_id,
        payload: { type: 'family_reminder', data: { ...r, recipients: undefined } },
      });
    }
  }
  return rows;
}

/**
 * แจ้งทันทีเมื่อเลื่อน/ยกเลิกนัด (ดร.ธงชัย 26 ต.ค. 2569 "หลังจากเลื่อนการนัดหมาย ส่งทางไลน์ให้กับลูกค้าและพนักงานทั้งคู่")
 * cases/repo.js updateVisit จดลง visit_change_outbox ในธุรกรรมเดียวกับการแก้ → cron ของ chat.kinorigin.com มารับไปส่ง
 *   moved     = เปลี่ยนวัน/เวลา (รวมเปลี่ยนแค่เวลาเริ่มหรือเวลาจบ และรวมเปลี่ยนคนพร้อมกัน) · cancelled = เปลี่ยนสถานะเป็นยกเลิก/ลบนัด
 *   reassigned = เปลี่ยนแค่คนไป — แจ้งพนักงานคนเก่า (ถอดงาน) คนใหม่ (ได้งาน) และญาติ/ลูกค้า (เปลี่ยนนักกายภาพ/ผู้ดูแล)
 *   ทุกแบบแจ้งทั้งสองฝั่ง (ผู้ใช้ขอ 16 พ.ย. 2569) — เดิม reassigned ไม่แจ้งญาติ และแก้แค่เวลาจบไม่นับว่าเลื่อน
 * ผู้รับ: พนักงานคนเก่า+คนใหม่ที่ผูก LINE (@kinjobs) · ญาติที่ผูกเคส + ลูกค้าที่ทัก LINE (Kin HomeCare)
 * แก้นัดเดียวกันหลายรอบก่อน cron มารับ = ส่งเฉพาะสถานะล่าสุด (เทียบจาก "ค่าเดิม" ของรอบแรก)
 * นัดที่ผ่านไปแล้ว (ทั้งวันเดิมและวันใหม่อยู่ในอดีต) ไม่แจ้ง — เป็นการแก้บันทึกย้อนหลัง ไม่ใช่การเลื่อนนัดจริง
 */
let changeReady = null;
export const ensureVisitChangeTable = () =>
  (changeReady ??= sql
    .run(
      `CREATE TABLE IF NOT EXISTS visit_change_outbox (
         change_id    INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
         visit_id     INTEGER NOT NULL,
         case_id      TEXT NOT NULL,
         kind         TEXT NOT NULL,
         old_date     TEXT, old_start TEXT, old_end TEXT, old_assignee TEXT,
         new_date     TEXT, new_start TEXT, new_end TEXT, new_assignee TEXT,
         created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
         claimed_at   TIMESTAMPTZ
       )`,
    )
    .then(() => sql.run('CREATE INDEX IF NOT EXISTS idx_visit_change_pending ON visit_change_outbox (created_at) WHERE claimed_at IS NULL'))
    // เหตุผลที่ยกเลิก (11 พ.ย. 2569) — ส่งไปกับข้อความแจ้งยกเลิก · ตารางเดิมในฐานจริงไม่มีคอลัมน์นี้
    .then(() => sql.run('ALTER TABLE visit_change_outbox ADD COLUMN IF NOT EXISTS reason TEXT'))
    // แอดมินเลือก "ไม่แจ้งญาติ" ตอนยกเลิก/ลบนัด (15 ธ.ค. 2569) — พนักงานยังได้แจ้งตามเดิม
    .then(() => sql.run('ALTER TABLE visit_change_outbox ADD COLUMN IF NOT EXISTS skip_family BOOLEAN NOT NULL DEFAULT FALSE'))
    // กระดิ่งในแอปของพนักงานถูกเขียนใน transaction เดียวกับ recordVisitChange — ตารางต้องมีก่อนเปิด tx
    .then(() => ensureStaffInbox())
    .catch((err) => {
      changeReady = null;
      throw err;
    }));

/**
 * เรียกใน transaction ของ updateVisit หลัง UPDATE แล้ว — before = แถวกะก่อนแก้ · after = ค่าที่ส่งมาแก้ (เฉพาะช่องที่เปลี่ยน)
 * notifyFamily = false → แจ้งเฉพาะพนักงาน ไม่ส่งถึงญาติ/ลูกค้า (แอดมินเลือกตอนยกเลิก/ลบนัด · 15 ธ.ค. 2569)
 */
export async function recordVisitChange(tx, caseId, visitId, before, after, changed, { reason = null, notifyFamily = true } = {}) {
  const cancelled = changed.includes('status') && after.status === 'cancelled' && before.status !== 'cancelled';
  // เวลาจบเปลี่ยนอย่างเดียว (09:00–10:00 → 09:00–11:00) ก็เป็นการเลื่อนเวลานัดที่ลูกค้าต้องรู้ (16 พ.ย. 2569)
  const moved = changed.some((c) => ['visit_date', 'planned_start', 'planned_end'].includes(c));
  const reassigned = changed.includes('assigned_to');
  if (!cancelled && !moved && !reassigned) return;
  if (!cancelled && (before.status === 'cancelled' || (after.status && after.status !== 'scheduled'))) return;
  const pick = (c) => (changed.includes(c) ? after[c] ?? null : before[c] ?? null);
  const row = {
    visit_id: visitId, case_id: caseId,
    kind: cancelled ? 'cancelled' : moved ? 'moved' : 'reassigned',
    old_date: before.visit_date, old_start: before.planned_start ?? null, old_end: before.planned_end ?? null, old_assignee: before.assigned_to ?? null,
    new_date: pick('visit_date'), new_start: pick('planned_start'), new_end: pick('planned_end'), new_assignee: pick('assigned_to'),
  };
  const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  /* นัดในอดีตปกติไม่แจ้ง (แก้บันทึกย้อนหลัง) — ยกเว้นแอดมินกดยกเลิกพร้อมใส่เหตุผลเอง (11 พ.ย. 2569)
     ปุ่ม "ยกเลิก" ในตารางนัดขึ้นเฉพาะนัดที่เลยวันแล้ว (ขาดงาน) ตั้งใจแจ้งพนักงาน/ญาติว่านัดนั้นยกเลิกเพราะอะไร */
  const announce = cancelled && Boolean(reason);
  if (!announce && row.old_date < today && row.new_date < today) return;
  await tx.run(
    `INSERT INTO visit_change_outbox (visit_id, case_id, kind, old_date, old_start, old_end, old_assignee, new_date, new_start, new_end, new_assignee, reason, skip_family)
     VALUES (:visit_id, :case_id, :kind, :old_date, :old_start, :old_end, :old_assignee, :new_date, :new_start, :new_end, :new_assignee, :reason, :skip_family)`,
    { ...row, reason: cancelled ? reason : null, skip_family: notifyFamily === false },
  );
  // กระดิ่งในแอปของพนักงาน (คนเก่า/คนใหม่ของกะ) — ทุกคน ไม่ว่าจะผูก LINE หรือไม่
  await inboxVisitChange(tx, { ...row, reason: cancelled ? reason : null });
}

/**
 * ข้อความสำเร็จรูปถึงญาติ/ลูกค้า (data.family_message ของ family_change) — ผู้ใช้ขอ 16 พ.ย. 2569:
 * "ข้อความแจ้งเลื่อนนัดกับแจ้งเปลี่ยนตัวนักกายภาพต้องไม่ใช่ข้อความเดียวกัน"
 * ฝั่ง chat.kinorigin.com เป็นคนวาดข้อความ LINE และเคยมีแค่แบบ "ยกเลิก" กับ "เลื่อน" — เปลี่ยนคนจึงออกมาเป็น
 * "แจ้งเลื่อนนัด จาก 15:00 เป็น 15:00" · ส่งข้อความที่เขียนเสร็จแล้วไปด้วย ฝั่ง chat ใช้ data.family_message ได้ตรงๆ
 * (data.family_title = หัวข้อสั้น ไว้ทำ alt text / การ์ด)
 */
const ROLE_TH = { therapist: 'นักกายภาพบำบัด', occupational_therapist: 'นักกิจกรรมบำบัด', speech_therapist: 'นักแก้ไขการพูด' };
const DOW_TH = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];
const MON_TH = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const dayTH = (key) => {
  if (!key) return '';
  const d = new Date(`${key}T00:00:00Z`);
  return `${DOW_TH[d.getUTCDay()]} ${d.getUTCDate()} ${MON_TH[d.getUTCMonth()]}`;
};
const slotTH = (p) => `${dayTH(p.date)}${p.start ? ` ${p.start}${p.end ? `–${p.end}` : ''} น.` : ''}`;
const roleTH = (s) => ROLE_TH[s?.position] ?? 'ผู้ดูแล';
const whoTH = (s) => (s?.name ? `คุณ${s.name}` : 'เจ้าหน้าที่');

export function familyChangeText(change) {
  const { kind, old: o, new: n } = change;
  const staffChanged = (o.staff?.employee_id ?? null) !== (n.staff?.employee_id ?? null);
  if (kind === 'cancelled') {
    return {
      title: 'แจ้งยกเลิกนัด',
      message: [`❌ แจ้งยกเลิกนัดค่ะ`, `นัด: ${slotTH(o)}`, change.reason ? `เหตุผล: ${change.reason}` : null,
        '', 'หากต้องการนัดวันใหม่ ตอบกลับในแชทนี้ได้เลยค่ะ 🙏'].filter((x) => x !== null).join('\n'),
    };
  }
  /* กะที่ยังไม่เคยมีคน แล้วเพิ่งได้คนไป (หัวหน้าพาร์ทเนอร์เลือกคน · ผู้ใช้ขอ 27 พ.ย. 2569)
     ไม่ใช่การ "เปลี่ยน" — เดิมขึ้น "จาก: เจ้าหน้าที่ → คุณเอ" ลูกค้าเข้าใจว่าเปลี่ยนตัว จึงแจ้งว่าใครจะไปแทน */
  if (kind === 'reassigned' && !o.staff && n.staff) {
    const role = roleTH(n.staff);
    return {
      title: `แจ้ง${role}ที่จะไป`,
      message: [`👤 แจ้ง${role}ที่จะไปค่ะ`, `นัด: ${slotTH(n)}`,
        `${whoTH(n.staff)} จะไปถึงบ้าน${n.start ? `ประมาณ ${n.start} น.` : 'ตามเวลานัด'}`,
        '', 'หากมีข้อสงสัย ตอบกลับในแชทนี้ได้เลยค่ะ 🙏'].join('\n'),
    };
  }
  if (kind === 'reassigned') {
    const role = roleTH(n.staff ?? o.staff);
    return {
      title: `แจ้งเปลี่ยน${role}`,
      message: [`🔄 แจ้งเปลี่ยน${role}ค่ะ`, `นัด: ${slotTH(n)} (วันและเวลาเดิม)`,
        `จาก: ${whoTH(o.staff)} → ${whoTH(n.staff)}`,
        `${role} (${whoTH(n.staff)}) จะไปถึงบ้าน${n.start ? `ประมาณ ${n.start} น.` : 'ตามเวลานัด'}`,
        '', 'หากมีข้อสงสัย ตอบกลับในแชทนี้ได้เลยค่ะ 🙏'].join('\n'),
    };
  }
  // moved — เลื่อนวัน/เวลา (ถ้าเปลี่ยนคนพร้อมกัน บอกด้วยอีกบรรทัด)
  const role = roleTH(n.staff ?? o.staff);
  // เดิมยังไม่มีคน แล้วได้คนพร้อมเลื่อน = บอกว่าใครจะไป ไม่ใช่ "เปลี่ยน" (เหตุผลเดียวกับด้านบน)
  const firstStaff = staffChanged && !o.staff && n.staff;
  return {
    title: staffChanged && !firstStaff ? `แจ้งเลื่อนนัดและเปลี่ยน${role}` : 'แจ้งเลื่อนนัด',
    message: [`📅 แจ้งเลื่อนนัดค่ะ`, `จากเดิม: ${slotTH(o)}`, `เป็น: ${slotTH(n)}`,
      firstStaff ? `${role}ที่จะไป: ${whoTH(n.staff)}`
        : staffChanged ? `เปลี่ยน${role}: ${whoTH(o.staff)} → ${whoTH(n.staff)}` : null,
      `${role} (${whoTH(n.staff)}) จะไปถึงบ้าน${n.start ? `ประมาณ ${n.start} น.` : 'ตามเวลานัด'}`,
      '', 'หากวันเวลาใหม่ไม่สะดวก ตอบกลับในแชทนี้ได้เลยค่ะ 🙏'].filter((x) => x !== null).join('\n'),
  };
}

/** จองรายการแจ้งเลื่อน/ยกเลิกที่ยังไม่ส่ง → รวมเป็นหนึ่งรายการต่อนัด (ค่าเดิมจากรอบแรก ค่าใหม่จากรอบล่าสุด) พร้อมผู้รับ */
export async function claimVisitChanges() {
  await ensureVisitChangeTable();
  await ensureFamilyTable();
  await ensureCustomerLineColumns();
  // รอ 2 นาทีหลังแก้ครั้งสุดท้าย — แอดมินมักแก้วันแล้วแก้เวลาต่อทันที ไม่ควรได้สองข้อความ
  const rows = await sql.all(
    `SELECT o.* FROM visit_change_outbox o
     WHERE o.claimed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM visit_change_outbox n
                        WHERE n.visit_id = o.visit_id AND n.claimed_at IS NULL AND n.created_at > now() - interval '2 minutes')
     ORDER BY o.change_id LIMIT 120`,
  );
  if (!rows.length) return [];
  const byVisit = new Map();
  for (const r of rows.sort((a, b) => a.change_id - b.change_id)) {
    const prev = byVisit.get(r.visit_id);
    byVisit.set(r.visit_id, prev ? { ...r, old_date: prev.old_date, old_start: prev.old_start, old_end: prev.old_end, old_assignee: prev.old_assignee,
      kind: r.kind === 'cancelled' ? 'cancelled' : prev.kind === 'moved' || r.kind === 'moved' ? 'moved' : r.kind,
      reason: r.reason ?? prev.reason ?? null,
      // รอบล่าสุดตัดสิน — เลื่อนนัด (แจ้งญาติ) แล้วยกเลิกแบบไม่แจ้งญาติภายใน 2 นาที = ญาติไม่ได้ข้อความใด ๆ
      skip_family: Boolean(r.skip_family) } : r);
  }
  const out = [];
  for (const r of byVisit.values()) {
    // เลื่อนไปแล้วเลื่อนกลับที่เดิม = ไม่มีอะไรเปลี่ยน ไม่ต้องรบกวนใคร
    if (r.kind !== 'cancelled' && r.old_date === r.new_date && (r.old_start ?? '') === (r.new_start ?? '')
        && (r.old_end ?? '') === (r.new_end ?? '') && r.old_assignee === r.new_assignee) continue;
    const info = await sql.one(
      `SELECT c.client_name, c.case_id,
              ${FAMILY_IDS} AS family,
              (SELECT json_agg(json_build_object('employee_id', e.employee_id, 'line_user_id', e.line_user_id,
                       'name', COALESCE(NULLIF(e.nickname, ''), e.first_name), 'position', e.position))
                 FROM employees e WHERE e.employee_id IN (:old_a, :new_a)) AS staff
       FROM cases c WHERE c.case_id = :case_id`,
      { case_id: r.case_id, old_a: r.old_assignee ?? '', new_a: r.new_assignee ?? '' },
    );
    if (!info) continue;
    const staff = info.staff ?? [];
    const find = (id) => staff.find((s) => s.employee_id === id) ?? null;
    const change = {
      kind: r.kind, visit_id: r.visit_id, case_id: r.case_id, client_name: info.client_name,
      // เหตุผลที่แอดมินใส่ตอนกดยกเลิก (ไม่มี = null) — ฝั่ง chat แสดงในข้อความแจ้งยกเลิก
      reason: r.kind === 'cancelled' ? r.reason ?? null : null,
      old: { date: r.old_date, start: r.old_start, end: r.old_end, staff: find(r.old_assignee) },
      new: { date: r.new_date, start: r.new_start, end: r.new_end, staff: find(r.new_assignee) },
      // ทุกแบบแจ้งญาติ/ลูกค้าด้วย รวมเปลี่ยนแค่คน (ผู้ใช้ขอ 16 พ.ย. 2569 — เดิมถือเป็นเรื่องภายใน ไม่แจ้ง)
      //   ข้อความฝั่งญาติของ reassigned ใช้ old.staff / new.staff (ชื่อ + ตำแหน่ง) บอกว่าใครจะไปแทน
      family: r.skip_family ? [] : info.family ?? [],
      change_id: r.change_id,
    };
    // ข้อความถึงญาติ — ชื่อช่องขึ้นต้น family_ ชัดว่าไม่ใช่ข้อความของพนักงาน (payload staff_change ก็พก data ก้อนนี้ไปด้วย)
    const text = familyChangeText(change);
    change.family_title = text.title;
    change.family_message = text.message;
    out.push(change);
    const people = [change.old.staff, change.new.staff].filter(
      (p, i, a) => p?.line_user_id && a.findIndex((q) => q?.employee_id === p.employee_id) === i,
    );
    for (const person of people) {
      await queueVisitNotification({
        key: `visit-change:${r.change_id}:staff:${person.line_user_id}`,
        channel: 'staff', recipient: person.line_user_id, eventKind: r.kind, visitId: r.visit_id,
        payload: { type: 'staff_change', data: change, recipient: person },
      });
    }
    /* เปลี่ยนคนเป็น "ยังไม่มีคน" (ส่งกะให้พาร์ทเนอร์รอเลือกคน · ถอดคนออก) ไม่แจ้งญาติ — ยังไม่รู้ว่าใครจะไป
       ญาติได้ข้อความตอนมีคนรับจริง (partners/ · 21 พ.ย. 2569) */
    const familyTargets = (r.kind === 'reassigned' && !r.new_assignee) || r.skip_family ? [] : change.family.slice(0, 6);
    for (const uid of familyTargets) {
      await queueVisitNotification({
        key: `visit-change:${r.change_id}:family:${uid}`,
        channel: 'family', recipient: uid, eventKind: r.kind, visitId: r.visit_id,
        payload: { type: 'family_change', data: change },
      });
    }
  }
  // mark แหล่งเหตุการณ์ว่า "เข้าคิวทนทานแล้ว" ไม่ใช่ "ส่งแล้ว"
  for (const r of byVisit.values()) {
    await sql.run(
      `UPDATE visit_change_outbox SET claimed_at = now()
        WHERE visit_id = :visitId AND change_id <= :changeId AND claimed_at IS NULL`,
      { visitId: r.visit_id, changeId: r.change_id },
    );
  }
  return out;
}

