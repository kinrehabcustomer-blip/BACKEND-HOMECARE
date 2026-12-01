import { sql } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { THERAPY_POSITIONS } from '../employees/schema.js';
import { addVisits } from './repo.js';

/**
 * นักกายภาพเสนอเวลาที่สะดวกรับงาน → แอดมินยืนยัน (ผู้ใช้ขอ 30 พ.ย. 2569)
 *
 * นักกายภาพ (สายบำบัดของ KIN · ไม่ใช่พาร์ทเนอร์) ลงช่วงเวลาที่พร้อมไปให้เคสที่ตัวเองผูกอยู่แล้ว
 * (ผู้รับผิดชอบหลัก หรืออยู่ในทีมของเคส) — ระหว่างรอขึ้นสถานะ "รออนุมัติ"
 * แอดมินคุยกับญาตินอกระบบแล้วกดยืนยัน = กลายเป็นนัดของนักกายภาพคนนั้นทันที (ผ่าน addVisits ตัวเดียวกับลงนัดปกติ
 * จึงได้ตัวล็อกจำนวนครั้งของแพ็ก · VN · แจ้งเตือนนัดตามระบบเดิม) · ญาติไม่ได้เห็นข้อเสนอ
 * เคสหลายคน: ต่างคนต่างเสนอ แอดมินยืนยันทีละรายการของแต่ละคน
 *
 * ข้อเสนอที่ยืนยันแล้วเก็บ visit_id ไว้ (นัดถูกลบภายหลัง = SET NULL) · ที่ไม่อนุมัติเก็บเหตุผลไว้ให้นักกายภาพเห็น
 * นักกายภาพถอนข้อเสนอที่ยังรออนุมัติได้เอง (ลบทิ้ง — ยังไม่มีใครตัดสิน ไม่ต้องเก็บประวัติ)
 */
let ready = null;
export const ensureProposalTable = () =>
  (ready ??= (async () => {
    await sql.run(`CREATE TABLE IF NOT EXISTS visit_proposals (
      proposal_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      case_id       TEXT NOT NULL REFERENCES cases (case_id) ON DELETE CASCADE ON UPDATE CASCADE,
      employee_id   TEXT NOT NULL REFERENCES employees (employee_id) ON DELETE CASCADE ON UPDATE CASCADE,
      visit_date    TEXT NOT NULL,
      planned_start TEXT NOT NULL,
      planned_end   TEXT NOT NULL,
      note          TEXT,
      status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      reject_reason TEXT,
      visit_id      INTEGER REFERENCES case_visits (visit_id) ON DELETE SET NULL,
      decided_by    TEXT,
      decided_at    TIMESTAMPTZ,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await sql.run('CREATE INDEX IF NOT EXISTS idx_visit_proposals_case ON visit_proposals (case_id, status)');
    await sql.run('CREATE INDEX IF NOT EXISTS idx_visit_proposals_employee ON visit_proposals (employee_id, visit_date)');
    // กดส่งซ้อนสองครั้ง/สองแท็บ = ไม่ได้ข้อเสนอซ้ำ (ตรวจซ้ำในโค้ดอย่างเดียวกันการชนกันพร้อมกันไม่ได้)
    await sql.run(`CREATE UNIQUE INDEX IF NOT EXISTS uq_visit_proposals_pending
      ON visit_proposals (case_id, employee_id, visit_date, planned_start) WHERE status = 'pending'`);
  })().catch((err) => {
    ready = null;
    throw err;
  }));

/** เสนอได้ล่วงหน้าไม่เกินกี่วัน และครั้งละกี่ช่วง — กันพิมพ์ผิดปีแล้วได้ข้อเสนอค้างเป็นร้อย */
export const MAX_PROPOSAL_DAYS_AHEAD = 120;
export const MAX_PROPOSALS_PER_SUBMIT = 31;

const todayTH = () => new Date(Date.now() + 7 * 3.6e6).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

/** ผู้ใช้คนนี้เสนอเวลาได้ไหม (ตำแหน่ง) — นักกายภาพ/กิจกรรมบำบัด/อรรถบำบัดของ KIN เท่านั้น */
export const canPropose = (user) => Boolean(user && THERAPY_POSITIONS.includes(user.position) && !user.partner_id);

/** อยู่กับเคสนี้ "ตอนนี้" (ผู้รับผิดชอบหลัก หรือในทีม) — ไม่นับคนที่เคยมีกะเฉย ๆ (เสนอเวลาให้เคสที่ไม่ได้ดูแลแล้วไม่ได้) */
async function onCase(db, employeeId, caseId) {
  return db.one(
    `SELECT c.case_id, c.status, c.client_name FROM cases c
     WHERE c.case_id = :cid
       AND (c.assigned_to = :eid OR EXISTS (SELECT 1 FROM case_team t WHERE t.case_id = c.case_id AND t.employee_id = :eid))`,
    { cid: caseId, eid: employeeId },
  );
}

/** เคสที่คนนี้เสนอเวลาได้ตอนนี้ (อยู่กับเคส + เคสยังไม่จบ) — ช่องเลือกเคสในตารางงาน / ธง can_propose ของหน้าเคส */
export async function proposableCases(user, caseId = null) {
  if (!canPropose(user)) return [];
  return sql.all(
    `SELECT c.case_id, c.client_name FROM cases c
     WHERE c.status NOT IN ('closed', 'cancelled') ${caseId ? 'AND c.case_id = :cid' : ''}
       AND (c.assigned_to = :eid OR EXISTS (SELECT 1 FROM case_team t WHERE t.case_id = c.case_id AND t.employee_id = :eid))
     ORDER BY c.client_name, c.case_id`,
    { eid: user.employee_id, cid: caseId },
  );
}

/** ช่วงเวลาที่ชนกับนัดอื่นของคนคนเดียวกัน (ทุกเคส) — ให้แอดมินเห็นก่อนกดยืนยัน */
const CLASH = `EXISTS (
  SELECT 1 FROM case_visits v
  WHERE v.assigned_to = p.employee_id AND v.visit_date = p.visit_date AND v.status <> 'cancelled'
    AND COALESCE(v.planned_start, '00:00') < p.planned_end
    /* ไม่มีเวลาจบ หรือข้ามเที่ยงคืน (จบ ≤ เริ่ม เช่น 20:00–08:00) = ถือว่าถึงเที่ยงคืน */
    AND (CASE WHEN v.planned_end IS NULL OR v.planned_end <= COALESCE(v.planned_start, '00:00') THEN '24:00'
              ELSE v.planned_end END) > p.planned_start)`;

const SELECT_PROPOSAL = `
  SELECT p.proposal_id, p.case_id, p.employee_id, p.visit_date, p.planned_start, p.planned_end, p.note,
         /* รออนุมัติแต่เลยวันที่เสนอแล้ว = "เลยวันแล้ว" (expired) — ยืนยันไม่ได้แล้ว ไม่ค้างในรายการ/กระดิ่งของแอดมิน */
         CASE WHEN p.status = 'pending' AND p.visit_date < to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD') THEN 'expired' ELSE p.status END AS status,
         p.reject_reason, p.visit_id, p.decided_at, p.created_at,
         e.first_name, e.last_name, e.nickname, e.position,
         c.client_name, c.status AS case_status,
         (SELECT d.first_name FROM employees d WHERE d.employee_id = p.decided_by) AS decided_by_name,
         ${CLASH} AS clash
  FROM visit_proposals p
  JOIN employees e ON e.employee_id = p.employee_id
  JOIN cases c ON c.case_id = p.case_id`;

/** ฝั่งนักกายภาพ: เสนอหลายช่วงในครั้งเดียว · ข้ามช่วงที่เสนอซ้ำ (รออยู่แล้ว) หรือมีนัดเวลานั้นอยู่แล้ว */
export async function propose(user, caseId, slots, note = null) {
  if (!canPropose(user)) throw new ApiError(403, 'เฉพาะนักกายภาพเท่านั้นที่เสนอเวลาได้');
  await ensureProposalTable();
  const kase = await onCase(sql, user.employee_id, caseId);
  if (!kase) throw new ApiError(404, 'ไม่พบเคสนี้ หรือไม่ใช่เคสที่คุณรับผิดชอบ');
  if (['closed', 'cancelled'].includes(kase.status)) throw new ApiError(409, 'เคสนี้จบไปแล้ว — เสนอเวลาเพิ่มไม่ได้');

  const today = todayTH();
  const last = addDays(today, MAX_PROPOSAL_DAYS_AHEAD);
  for (const s of slots) {
    if (s.date < today) throw new ApiError(400, `วันที่ ${s.date} ผ่านไปแล้ว — เสนอได้ตั้งแต่วันนี้เป็นต้นไป`);
    if (s.date > last) throw new ApiError(400, `เสนอล่วงหน้าได้ไม่เกิน ${MAX_PROPOSAL_DAYS_AHEAD} วัน`);
    if (s.start >= s.end) throw new ApiError(400, `ช่วงเวลา ${s.start}–${s.end} ไม่ถูกต้อง — เวลาจบต้องหลังเวลาเริ่ม`);
  }

  const taken = await sql.all(
    `SELECT visit_date, planned_start FROM visit_proposals
       WHERE case_id = :cid AND employee_id = :eid AND status = 'pending'
     UNION
     SELECT visit_date, planned_start FROM case_visits
       WHERE case_id = :cid AND assigned_to = :eid AND status <> 'cancelled'`,
    { cid: caseId, eid: user.employee_id },
  );
  const seen = new Set(taken.map((r) => `${r.visit_date}|${r.planned_start ?? ''}`));
  const fresh = [];
  for (const s of slots) {
    const key = `${s.date}|${s.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(s);
  }
  let added = 0;
  if (fresh.length) {
    const params = { cid: caseId, eid: user.employee_id, note: note || null };
    const values = fresh.map((s, i) => {
      Object.assign(params, { [`d${i}`]: s.date, [`s${i}`]: s.start, [`e${i}`]: s.end });
      return `(:cid, :eid, :d${i}, :s${i}, :e${i}, :note)`;
    });
    added = await sql.run(
      `INSERT INTO visit_proposals (case_id, employee_id, visit_date, planned_start, planned_end, note)
       VALUES ${values.join(', ')}
       ON CONFLICT (case_id, employee_id, visit_date, planned_start) WHERE status = 'pending' DO NOTHING`,
      params,
    );
  }
  return { added, skipped: slots.length - added, proposals: await listMine(user.employee_id, { caseId }) };
}

/**
 * ฝั่งนักกายภาพ: ข้อเสนอของตัวเอง — ?caseId (หน้าเคส) หรือ ?month=YYYY-MM (ตารางงาน)
 * ไม่ส่งตัวไหนมา = ของวันนี้เป็นต้นไป · ที่ยืนยันแล้วไม่ต้องส่ง (กลายเป็นนัดในตารางอยู่แล้ว) ยกเว้นดูรายเคส
 */
export async function listMine(employeeId, { caseId = null, month = null } = {}) {
  await ensureProposalTable();
  const where = ['p.employee_id = :eid'];
  const params = { eid: employeeId };
  if (caseId) {
    where.push('p.case_id = :cid', "(p.status = 'pending' OR p.visit_date >= :since)");
    Object.assign(params, { cid: caseId, since: addDays(todayTH(), -14) });
  } else if (month) {
    where.push("p.visit_date LIKE :month || '-%'", "p.status <> 'approved'");
    params.month = month;
  } else {
    where.push('p.visit_date >= :today', "p.status <> 'approved'");
    params.today = todayTH();
  }
  return sql.all(`${SELECT_PROPOSAL} WHERE ${where.join(' AND ')} ORDER BY p.visit_date, p.planned_start, p.proposal_id`, params);
}

/** ฝั่งนักกายภาพ: ถอนข้อเสนอที่ยังรออนุมัติ (ตัดสินแล้วถอนไม่ได้ — ยืนยันแล้วเป็นนัดไปแล้ว ต้องให้แอดมินแก้) */
export async function withdraw(employeeId, proposalId) {
  await ensureProposalTable();
  const gone = await sql.run(
    `DELETE FROM visit_proposals WHERE proposal_id = :id AND employee_id = :eid AND status = 'pending'`,
    { id: proposalId, eid: employeeId },
  );
  if (!gone) throw new ApiError(404, 'ไม่พบข้อเสนอนี้ หรือแอดมินตัดสินไปแล้ว');
}

/** ฝั่งแอดมิน: ข้อเสนอที่รออนุมัติ — ของเคสเดียว หรือทั้งระบบ (หน้าตารางงาน/กระดิ่ง) · เรียงตามวันที่เสนอ */
export async function listPending({ caseId = null } = {}) {
  await ensureProposalTable();
  return sql.all(
    `${SELECT_PROPOSAL}
     WHERE p.status = 'pending' AND p.visit_date >= :today
       ${caseId ? 'AND p.case_id = :cid' : "AND c.status NOT IN ('closed', 'cancelled')"}
     ORDER BY p.visit_date, p.planned_start, p.proposal_id`,
    { cid: caseId, today: todayTH() },
  );
}

/** จำนวนที่รออนุมัติ (วันนี้เป็นต้นไป · เคสยังเดินอยู่) — กระดิ่งหลังบ้าน */
export async function pendingCount() {
  await ensureProposalTable();
  const row = await sql.one(
    `SELECT COUNT(*)::int AS n FROM visit_proposals p JOIN cases c ON c.case_id = p.case_id
     WHERE p.status = 'pending' AND p.visit_date >= :today AND c.status NOT IN ('closed', 'cancelled')`,
    { today: todayTH() },
  );
  return row?.n ?? 0;
}

async function pendingOf(caseId, proposalId) {
  await ensureProposalTable();
  const p = await sql.one('SELECT * FROM visit_proposals WHERE proposal_id = :id AND case_id = :cid', { id: proposalId, cid: caseId });
  if (!p) throw new ApiError(404, 'ไม่พบข้อเสนอนี้');
  if (p.status !== 'pending') throw new ApiError(409, p.status === 'approved' ? 'ข้อเสนอนี้ยืนยันไปแล้ว' : 'ข้อเสนอนี้ไม่อนุมัติไปแล้ว');
  if (p.visit_date < todayTH()) throw new ApiError(409, 'วันที่เสนอผ่านไปแล้ว — ให้นักกายภาพเสนอใหม่');
  return p;
}

/**
 * ฝั่งแอดมิน: ยืนยัน = ลงนัดให้นักกายภาพคนนั้นตามวัน/เวลาที่เสนอ (route ตรวจสถานะพนักงานด้วย ensureAssignable ก่อน)
 * กันกดพร้อมกันสองคน: จองสถานะ approved ก่อน (WHERE pending) แล้วค่อยลงนัด — ลงนัดไม่ผ่าน (เต็มแพ็ก ฯลฯ) = คืนเป็นรออนุมัติ
 * มีนัดคนเดียวกันเวลาเดียวกันอยู่แล้ว (addVisits ข้าม) = ผูกกับนัดนั้นแทน ไม่ได้นัดซ้อน
 */
export async function approve(caseId, proposalId, actor) {
  const p = await pendingOf(caseId, proposalId);
  if (!(await onCase(sql, p.employee_id, caseId))) {
    throw new ApiError(409, 'นักกายภาพคนนี้ไม่ได้อยู่ในทีมของเคสนี้แล้ว — เพิ่มเข้าทีมก่อน หรือกด "ไม่อนุมัติ"');
  }
  const claimed = await sql.run(
    `UPDATE visit_proposals SET status = 'approved', decided_by = :by, decided_at = now()
     WHERE proposal_id = :id AND status = 'pending'`,
    { id: proposalId, by: actor?.employee_id ?? null },
  );
  if (!claimed) throw new ApiError(409, 'ข้อเสนอนี้ถูกตัดสินไปแล้ว');

  let result;
  try {
    result = await addVisits(caseId, [p.visit_date], {
      assigned_to: p.employee_id,
      planned_start: p.planned_start,
      planned_end: p.planned_end,
    });
  } catch (err) {
    await sql.run(
      `UPDATE visit_proposals SET status = 'pending', decided_by = NULL, decided_at = NULL WHERE proposal_id = :id`,
      { id: proposalId },
    ).catch(() => {});
    throw err;
  }
  const visitId =
    result.inserted_ids[0] ??
    result.visits.find(
      (v) => v.visit_date === p.visit_date && v.assigned_to === p.employee_id && v.planned_start === p.planned_start && v.status !== 'cancelled',
    )?.visit_id ??
    null;
  await sql.run('UPDATE visit_proposals SET visit_id = :vid WHERE proposal_id = :id', { vid: visitId, id: proposalId });
  return { ...result, proposal_id: proposalId, visit_id: visitId, employee_id: p.employee_id };
}

/** ฝั่งแอดมิน: ไม่อนุมัติ (เหตุผลไม่บังคับ — นักกายภาพเห็นในหน้าเคส/กระดิ่ง) */
export async function reject(caseId, proposalId, actor, reason = null) {
  const p = await pendingOf(caseId, proposalId);
  const done = await sql.run(
    `UPDATE visit_proposals SET status = 'rejected', reject_reason = :reason, decided_by = :by, decided_at = now()
     WHERE proposal_id = :id AND status = 'pending'`,
    { id: proposalId, by: actor?.employee_id ?? null, reason: reason || null },
  );
  if (!done) throw new ApiError(409, 'ข้อเสนอนี้ถูกตัดสินไปแล้ว');
  return { ...p, status: 'rejected', reject_reason: reason || null };
}
