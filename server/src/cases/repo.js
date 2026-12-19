import { sql, transaction, nextCaseId } from '../db/index.js';
import { ensureCategories } from '../categories/repo.js';
import { likeEscape } from '../lib/likeEscape.js';
import { caseCode, caseIdForPatient, isCaseOfPatient } from './caseCode.js';
import { issueForVisits, withProcedureNumbers } from './visitNumbers.js';
/* รายการช่องของรายงานมาจาก schema.js ที่เดียว — ฟอร์มมี 80 กว่าช่อง การก๊อปรายชื่อมาไว้สองที่
   แปลว่าวันหนึ่งจะมีช่องที่ผ่าน validation แล้วแต่ไม่ถูกเขียนลงตาราง (บันทึกสำเร็จแต่ข้อมูลหาย)
   ต่างจากตาราง cases ที่ยังประกาศ COLUMNS เอง เพราะช่องน้อยและมีคอลัมน์ที่ระบบเติมเองปนอยู่ */
import { REPORT_CONTENT_FIELDS, PATIENT_PENDING, MAX_REPORT_IMAGES, END_BEFORE_START } from './schema.js';
import { ensurePatientCodeFree } from '../patients/repo.js';
import { decodeImage, FRONT_POSITIONS } from '../employees/schema.js';
import { ApiError } from '../lib/errors.js';
import { renameCaseRefs, deleteCaseRefs } from '../lib/caseRefs.js';
import { ensureAddonLink, promoteDueAddons, bundleCoveredSql, currentAddonRound, prepaidCoveredSql } from './addonLink.js';
import { physioQuota } from './physioQuota.js';
import { ensureFormatDays } from '../packages/formatDays.js';
import { ensureVisitReminderColumns, ensureVisitChangeTable, recordVisitChange } from '../notify/visitReminders.js';
export { physioQuota };
import { normalizeAddons, addonsTotal } from '../lib/addons.js';

const COLUMNS = [
  'title',
  'case_type',
  'customer_id', // ผู้ว่าจ้าง (ข้อมูลผู้รับบริการด้านล่างถูกคัดลอกมาไว้ในเคส)
  'patient_id',  // ผู้รับการดูแล (แฟ้มถาวรใน patients) — ต่างจาก customer_id ที่เป็นผู้จ่ายเงิน

  // บริการที่เคสนี้เลือกใช้ (ค่าจ้าง fee คัดลอกจากราคาของสิ่งที่เลือก ไม่ใช่อ่านสดจากตารางราคา)
  'service_kind',   // 'homecare' = ใช้ตารางเรทด้านล่าง | 'physio' = ใช้แพ็คเกจกายภาพบำบัด
  'pkg_grade_id',   // [homecare] เกรดการดูแล (ว่างได้ถ้ารูปแบบไม่อิงเกรด เช่น รายวัน/สัปดาห์)
  'pkg_format_id',  // [homecare] รูปแบบบริการ
  'pkg_staff_tier', // [homecare] ระดับพนักงาน CG/NA/PN
  'pkg_english',    // [homecare/กายภาพ] พนักงานสื่อสารภาษาอังกฤษ (fee รวมค่าภาษาแล้ว)
  'physio_package_id', // [physio] แพ็คเกจกายภาพบำบัดที่ซื้อ
  'pkg_quantity',      // [ทั้งสองสาย] ซื้อกี่แพ็ก (รายเดือน × 2 = สองเดือน) — fee/staff_pay/โควตาวัน-ครั้ง คูณด้วยตัวนี้

  // เคสที่เข้าระบบกลางทาง — ยอดยกมาจากก่อนมีในระบบ (ดู addonLink.js · normalizeCarry/assertCarry ด้านล่าง)
  'joined_midway',
  'carried_used',
  'carried_paid',
  'carried_staff_paid',

  // รายละเอียดผู้รับบริการ
  'client_name',
  'patient_gender',
  'patient_age',
  'weight_kg',
  'height_cm',
  'medical_history',
  'current_symptoms',
  'medical_devices',
  'care_goal',

  // รายละเอียดการใช้บริการ
  'service_start_preference',
  'address',
  'client_phone',
  'nurse_call_preference',

  'start_date',
  'end_date',
  'fee',       // ค่าบริการที่ลูกค้าจ่าย
  'staff_pay', // ค่าจ้างที่พนักงานได้ — คัดลอกจากแพ็คเกจ/เรทตอนเลือกบริการ (snapshot เหมือน fee)
  'addons',    // อุปกรณ์เสริมที่คิดเงินเพิ่ม (JSONB) — บวกเข้ายอดใบแจ้งหนี้ ไม่รวมใน fee

  // พิกัดสถานที่ดูแล (geofence)
  'geo_lat',
  'geo_lng',
  'geofence_radius_m',

  'note',
];

let priceSnapshotReady = null;
export const ensureCasePriceSnapshots = () =>
  (priceSnapshotReady ??= (async () => {
    await sql.run('ALTER TABLE cases ADD COLUMN IF NOT EXISTS service_list_price_snapshot DOUBLE PRECISION');
    await sql.run('ALTER TABLE cases ADD COLUMN IF NOT EXISTS service_customer_price_snapshot DOUBLE PRECISION');
  })().catch((err) => { priceSnapshotReady = null; throw err; }));

/* แพ็กกายภาพเสริมของเคส Homecare (cases.addon_of) — ตัวเติมคอลัมน์ย้ายไป ./addonLink.js (repo อื่นใช้ร่วม)
   export ต่อจากที่นี่ด้วย ที่อื่นที่ import จาก cases/repo.js อยู่แล้วไม่ต้องแก้ */
export { ensureAddonLink };

/** จำนวนแพ็กที่ซื้อ — ว่าง/ผิดรูป = 1 (เคสก่อนมีช่องนี้ และ API ที่ไม่ได้ส่งมา) */
export const packQty = (s) => {
  const n = Math.trunc(Number(s?.pkg_quantity));
  return Number.isFinite(n) && n >= 1 ? n : 1;
};

/* ราคาเต็ม/ราคาขายที่จดไว้ = ราคาต่อแพ็ก × จำนวนแพ็ก (17 พ.ย. 2569) · fee ที่หน้าเว็บส่งมาคูณจำนวนไว้แล้ว ไม่คูณซ้ำ */
async function servicePriceSnapshot(db, s) {
  const qty = packQty(s);
  const times = (v) => (v == null ? null : Math.round(v * qty * 100) / 100);
  if (s.physio_package_id) {
    const p = await db.one(
      'SELECT original_price, special_price, english_fee FROM physio_packages WHERE physio_package_id = :id',
      { id: s.physio_package_id },
    );
    /* ค่าภาษาอังกฤษบวกเข้าทั้งราคาเต็มและราคาที่ขาย — fee ของเคสรวมค่าภาษาแล้ว
       ถ้าบวกแค่ฝั่งเดียว ใบแจ้งหนี้จะคิดส่วนลด (ราคาเต็ม − fee) ได้น้อยกว่าจริงเท่ากับค่าภาษา */
    const english = s.pkg_english ? Number(p?.english_fee ?? 0) : 0;
    const plus = (v) => (v == null ? null : v + english);
    return {
      list: times(plus(p?.original_price ?? null)),
      customer: s.fee ?? times(plus(p?.special_price ?? p?.original_price ?? null)),
    };
  }
  if (s.pkg_format_id && s.pkg_staff_tier) {
    const r = await db.one(
      `SELECT customer_price, discount_percent, discount_amount FROM pkg_rates
        WHERE format_id=:format AND grade_id IS NOT DISTINCT FROM :grade AND staff_tier=:tier`,
      { format: s.pkg_format_id, grade: s.pkg_grade_id ?? null, tier: s.pkg_staff_tier },
    );
    const list = r?.customer_price ?? null;
    // % ก่อนเฉพาะเมื่อ > 0 — กติกาเดียวกับ discountOf (packages/repo.js) และหน้าจอ (ตรวจ 13 พ.ย. 2569)
    // เดิมเช็คแค่ "ไม่ว่าง": ใส่ 0% + ลด 500 บาท หน้าจอขาย 1,500 แต่ราคาที่จดในเคสเป็น 2,000
    const discount = r?.discount_percent != null && Number(r.discount_percent) > 0
      ? Number(list || 0) * Number(r.discount_percent) / 100
      : Number(r?.discount_amount || 0);
    return { list: times(list), customer: s.fee ?? (list == null ? null : times(Math.max(0, list - discount))) };
  }
  return { list: null, customer: s.fee ?? null };
}

const NOW = `to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS')`;

/* ราคาเต็มกับราคาขายของแพ็กกายภาพ (รวมค่าภาษาอังกฤษถ้าเคสเลือก) — สูตรเดียวกับ servicePriceSnapshot */
const PHYSIO_ENGLISH = `(CASE WHEN c.pkg_english THEN COALESCE(p.english_fee, 0) ELSE 0 END)`;
/* × c.pkg_quantity — เคสที่ซื้อหลายแพ็กจดราคาไว้เป็นยอดรวมทุกแพ็ก (ดู servicePriceSnapshot) */
const PHYSIO_LIST = `((p.original_price + ${PHYSIO_ENGLISH}) * c.pkg_quantity)`;
const PHYSIO_NET = `((COALESCE(p.special_price, p.original_price) + ${PHYSIO_ENGLISH}) * c.pkg_quantity)`;
/* ตารางเรท Homecare — ราคาตั้ง และราคาหลังส่วนลดของแถวนั้น */
const RATE_NET = `(GREATEST(0, r.customer_price - CASE WHEN r.discount_percent > 0
                    THEN r.customer_price * r.discount_percent / 100 ELSE COALESCE(r.discount_amount, 0) END) * c.pkg_quantity)`;
const money = (v) => (v == null ? 'ไม่มี' : Number(v).toLocaleString('th-TH'));

/**
 * แก้ราคาแพ็ก/เรทแล้ว → เคสที่ยังเปิดอยู่ "ที่ขายในราคาเดียวกับแพ็กตอนนี้" ปรับราคาเต็ม (ตัวตั้งของส่วนลดบนใบแจ้งหนี้) ตาม
 *
 * เคสจำราคาไว้ ณ วันเปิด (service_*_price_snapshot) เพื่อไม่ให้การขึ้น/ลดราคาแพ็กไปเปลี่ยนยอดของลูกค้าที่ซื้อไปแล้ว
 * แต่ราคาเต็มเป็นแค่ "ที่มาของส่วนลด" ที่โชว์บนใบ ไม่ใช่ยอดที่เก็บ — เจอจริง 9 พ.ย. 2569: แพ็ก 10 ครั้ง 3 เดือน
 * เลิกโปร (ราคาเต็ม 18,000 → 15,000 ขาย 15,000 เท่าเดิม) แต่ใบของเคสเก่ายังขึ้น "ส่วนลด 3,000" ทั้งที่ระบบไม่มีส่วนลดแล้ว
 *
 * ปรับเฉพาะเคสที่ยอดขาย (snapshot ราคาลูกค้า) = ราคาขายของแพ็กตอนนี้ — ยอดที่ลูกค้าจ่ายจึงไม่ขยับแม้แต่บาทเดียว
 * เคสที่ขายราคาอื่น (ขึ้นราคาแพ็ก · ต่อรองราคาเอง) ไม่แตะ — ส่วนลดบนใบของเขายังเป็นของจริง ณ วันที่ซื้อ
 * เคสปิด/ยกเลิกแล้วไม่แตะ (ตัวเลขถูกใช้ไปแล้ว) · ลงประวัติเคสทุกเคสที่ปรับ
 * คืนรหัสเคสที่ปรับ — ผู้เรียกเอาไปซิงก์ใบร่างต่อ (ใบที่ออก/ส่งลูกค้าแล้วไม่ซิงก์ทับอยู่แล้ว)
 */
export async function refreshListPriceSnapshots({ physioPackageId = null, homecareRates = false }, actor = null) {
  if (!physioPackageId && !homecareRates) return [];
  await ensureAddonLink(); // คอลัมน์ pkg_quantity — ALTER ในทรานแซกชันที่ถือล็อกแถว cases ไม่ได้ จึงเตรียมก่อนเปิด
  return transaction(async (tx) => {
    const rows = physioPackageId
      ? await tx.all(
        `UPDATE cases c
         SET service_list_price_snapshot = ${PHYSIO_LIST}, updated_at = ${NOW}
         FROM physio_packages p, (SELECT case_id, service_list_price_snapshot AS old_list FROM cases) o
         WHERE p.physio_package_id = :id AND c.physio_package_id = p.physio_package_id AND o.case_id = c.case_id
           AND c.status NOT IN ('closed', 'cancelled')
           AND abs(c.service_customer_price_snapshot - ${PHYSIO_NET}) < 0.005
           AND c.service_list_price_snapshot IS DISTINCT FROM ${PHYSIO_LIST}
         RETURNING c.case_id, o.old_list, c.service_list_price_snapshot AS new_list, c.service_customer_price_snapshot AS net, p.name`,
        { id: physioPackageId },
      )
      : await tx.all(
        `UPDATE cases c
         SET service_list_price_snapshot = r.customer_price * c.pkg_quantity, updated_at = ${NOW}
         FROM pkg_rates r, (SELECT case_id, service_list_price_snapshot AS old_list FROM cases) o
         WHERE r.format_id = c.pkg_format_id AND r.grade_id IS NOT DISTINCT FROM c.pkg_grade_id
           AND r.staff_tier = c.pkg_staff_tier AND c.physio_package_id IS NULL AND o.case_id = c.case_id
           AND c.status NOT IN ('closed', 'cancelled')
           AND r.customer_price IS NOT NULL
           AND abs(c.service_customer_price_snapshot - ${RATE_NET}) < 0.005
           AND c.service_list_price_snapshot IS DISTINCT FROM r.customer_price * c.pkg_quantity
         RETURNING c.case_id, o.old_list, c.service_list_price_snapshot AS new_list, c.service_customer_price_snapshot AS net, NULL AS name`,
      );
    for (const r of rows) {
      await logEvent(tx, r.case_id, 'edited',
        `ราคาเต็มตาม${r.name ? `แพ็ก ${r.name}` : 'ตารางเรท'}ที่แก้ใหม่: ${money(r.old_list)} → ${money(r.new_list)}`
          + ` (ยอดที่ลูกค้าจ่าย ${money(r.net)} เท่าเดิม — เปลี่ยนแค่ส่วนลดที่แสดงบนใบแจ้งหนี้)`, actor);
    }
    return rows.map((r) => r.case_id);
  });
}

/**
 * ข้อมูลความปลอดภัยของผู้รับบริการที่ต้อง "อ่านสดจากแฟ้ม" ไม่ใช่ snapshot ของเคส
 *
 * เคสคัดลอกข้อมูลไว้ตอนเปิด ซึ่งถูกสำหรับราคา/ผู้จ่าย (ใบที่ปิดไปแล้วต้องไม่ขยับ)
 * แต่ผิดสำหรับ "แพ้ยา / โรคประจำตัว" — แก้แฟ้มผู้รับบริการแล้วคนที่ไปหน้างานยังเห็นของเก่า
 * แพ้ยาไม่เคยถูกคัดลอกลงเคสด้วยซ้ำ พนักงานภาคสนามจึงไม่เคยเห็นเลย
 *
 * medical_history_stale = แฟ้มผู้รับบริการกับ snapshot ในเคสไม่ตรงกันแล้ว → ขึ้นป้ายเตือนให้ไปดูของจริง
 * ต้องมี alias c (cases) และ pt (patients) ใน query ที่เอาไปใช้
 */
const PATIENT_LIVE = `
  pt.allergies       AS patient_allergies,
  pt.food_allergies  AS patient_food_allergies,
  pt.blood_type      AS patient_blood_type,
  pt.medical_history AS patient_medical_history,
  (c.patient_id IS NOT NULL AND pt.medical_history IS DISTINCT FROM c.medical_history) AS medical_history_stale
`;

/** ใช้ครบแพ็กแล้ว (19 ธ.ค. 2569 · ผู้ใช้ขอ "ให้ขึ้นรอยืนยันปิดเคสเมื่อใช้ครบ") — ตรงกับ "ครบแล้ว" บนแผงสรุปในหน้าเคส
    เพดาน = ครั้งของแพ็กกายภาพ / วันของรูปแบบ Homecare × จำนวนแพ็ก (กติกาเดียวกับ physioQuota.js)
    ใช้ไป = ยอดยกมา + กายภาพ: นัดที่เสร็จแล้ว (status done) · Homecare: วันที่มีคนเช็คอิน (วันละหลายกะนับหนึ่ง)
    ไม่มีเพดาน (รายวัน / แพ็กไม่ตั้งจำนวน) = ไม่มีวันครบ → FALSE · a = alias ของ cases (ใช้กับแพ็กเสริมใน SELECT_CASE ด้วย)
    อ่าน pkg_service_formats.days — ensureAddonLink เตรียมคอลัมน์ไว้ให้แล้ว
    ต้องประกาศก่อน SELECT_CASE (template ถูกประกอบตอนโหลดโมดูล) */
const packUsedUpSql = (a) => `COALESCE((
  SELECT u.cap > 0 AND u.used >= u.cap FROM (SELECT
    ${a}.pkg_quantity * CASE WHEN ${a}.physio_package_id IS NOT NULL
      THEN (SELECT up.sessions FROM physio_packages up WHERE up.physio_package_id = ${a}.physio_package_id)
      ELSE (SELECT uf.days FROM pkg_service_formats uf WHERE uf.format_id = ${a}.pkg_format_id) END AS cap,
    ${a}.carried_used + CASE WHEN ${a}.physio_package_id IS NOT NULL
      THEN (SELECT COUNT(*) FROM case_visits uv WHERE uv.case_id = ${a}.case_id AND uv.status = 'done')
      ELSE (SELECT COUNT(DISTINCT uv.visit_date) FROM case_visits uv
             WHERE uv.case_id = ${a}.case_id AND uv.check_in_at IS NOT NULL) END AS used) u
), FALSE)`;
const PACK_USED_UP_SQL = packUsedUpSql('c');

// ดึงชื่อพนักงานที่รับเคสและชื่อลูกค้ามาด้วยเลย หน้าเว็บจะได้ไม่ต้องยิง API ซ้ำทีละแถว
//
// ราคาเต็มก่อนลดของทั้งสองสาย (physio_original_price / rate_customer_price) ดึงมาด้วย
// เพราะ fee ของเคสเป็น "ราคาสุทธิหลังลด" — ใบแจ้งหนี้ต้องรู้ราคาเต็มถึงจะแยกบรรทัดส่วนลดออกมาได้
// (ดู invoices/repo.js → priceParts) ส่วนตัวเลขที่ใช้จริงบนใบถูกคัดลอกไว้ในใบตั้งแต่ตอนออก จึงไม่ไหลตามทีหลัง
const SELECT_CASE = `
  SELECT c.*,
         e.first_name || ' ' || e.last_name AS assigned_name,
         e.position                         AS assigned_position,
         e.phone                            AS assigned_phone,
         cu.name                            AS customer_name,
         g.name                             AS grade_name,
         f.name                             AS format_name,
         f.graded                           AS format_graded,
         f.category                         AS format_category,
         pp.name                            AS physio_package_name,
         /* รหัสแพ็คเกจ (packages/codes.js) — ป้ายให้คนอ่าน ไม่ใช่ตัวเชื่อม · Homecare มาจากช่องเรทที่ตรงกับเคส */
         pp.code                            AS physio_package_code,
         r.code                             AS pkg_rate_code,
         /* ซื้อหลายแพ็ก (pkg_quantity) = จำนวนครั้ง/อายุรวมทุกแพ็ก · physio_package_sessions = ต่อแพ็ก (ไว้เขียน "10 ครั้ง × 2") */
         pp.sessions * c.pkg_quantity       AS physio_sessions,
         pp.sessions                        AS physio_package_sessions,
         pp.duration_months * c.pkg_quantity AS physio_duration_months,
         pp.original_price                  AS physio_original_price,
         pp.staff_pay                       AS physio_staff_pay,
         r.customer_price                   AS rate_customer_price,
         r.staff_pay                        AS rate_staff_pay,
         /* คนอื่นในเคสนอกจากคนที่ assigned_to อ้างอยู่ — หน้ารายการต้องบอกได้ว่า "ใครดูแลเคสนี้บ้าง"
            ไม่ใช่โชว์ชื่อเดียวทั้งที่มีสองคน ทำเป็น subquery ไม่ใช่ JOIN + GROUP BY
            เพราะ SELECT นี้ถูกใช้ทั้งดึงทีละใบและดึงเป็นหน้า การ GROUP BY จะลามไปทุกคอลัมน์ */
         (SELECT string_agg(te.first_name || ' ' || te.last_name, ' · ' ORDER BY t.added_at, t.employee_id)
          FROM case_team t
          JOIN employees te ON te.employee_id = t.employee_id
          WHERE t.case_id = c.case_id) AS team_names,
         (SELECT COUNT(*)::int FROM case_team t WHERE t.case_id = c.case_id) AS team_count,
         /* ทีมดูแลแบบมีรหัส (19 ธ.ค. 2569) — คอลัมน์ "ทีม" ในรายการเคสเป็นวงกลมอักษรย่อ กดแล้วเห็นชื่อ/รหัส/ตำแหน่ง/เบอร์
            และลิงก์ไปหน้าพนักงาน · คนหลัก (assigned_to) มาก่อน แล้วตามลำดับที่เพิ่มเข้าทีม (เหมือน team_names) */
         COALESCE((SELECT json_agg(json_build_object(
                   'employee_id', m.employee_id, 'first_name', m.first_name, 'last_name', m.last_name,
                   'position', m.position, 'phone', m.phone, 'lead', m.lead)
                 ORDER BY m.lead DESC, m.added_at, m.employee_id)
          FROM (SELECT le.employee_id, le.first_name, le.last_name, le.position, le.phone, TRUE AS lead, NULL::text AS added_at
                  FROM employees le WHERE le.employee_id = c.assigned_to
                UNION ALL
                SELECT te.employee_id, te.first_name, te.last_name, te.position, te.phone, FALSE, t.added_at::text
                  FROM case_team t JOIN employees te ON te.employee_id = t.employee_id
                 WHERE t.case_id = c.case_id AND t.employee_id IS DISTINCT FROM c.assigned_to) m), '[]'::json) AS team,
         /* บริษัทพาร์ทเนอร์ที่ได้นัดล่าสุดของเคสนี้ (ไม่นับนัดที่ยกเลิก) — ป้าย "ส่งให้พาร์ทเนอร์" (11 ธ.ค. 2569) */
         (SELECT pt.name FROM case_visits pv JOIN partners pt ON pt.partner_id = pv.partner_id
           WHERE pv.case_id = c.case_id AND pv.status <> 'cancelled'
           ORDER BY pv.visit_date DESC, pv.visit_id DESC LIMIT 1) AS partner_name,
         /* รอบถัดไปของเคสนี้ (ต่อเคสแล้ว) — ไม่นับรอบที่ยกเลิก เพราะยกเลิกแล้วต้องต่อใหม่ได้ */
         (SELECT r.case_id FROM cases r
          WHERE r.renewed_from = c.case_id AND r.status <> 'cancelled'
          ORDER BY r.created_at DESC LIMIT 1) AS renewed_to,
         /* แพ็กกายภาพเสริมที่รวมอยู่ในเคสนี้ (ซื้อมาพร้อมกัน เก็บเงินรวมใบเดียว — ดู bill_with_parent)
            หน้ารายการ/ป๊อปอัปแสดงเป็นส่วนหนึ่งของเคส Homecare ไม่ใช่เคสแยก (ดร.ธงชัย 9 พ.ย. 2569 "ยึด homecare เป็นหลัก")
            ต้องเรียก ensureAddonLink ก่อนใช้ SELECT นี้ (คอลัมน์สร้างแบบ lazy) */
         (SELECT json_agg(json_build_object(
                   'case_id', b.case_id, 'status', b.status, 'fee', b.fee,
                   'name', bp.name, 'sessions', bp.sessions * b.pkg_quantity, 'pkg_quantity', b.pkg_quantity,
                   'assigned_to', b.assigned_to)
                 ORDER BY b.created_at, b.case_id)
          FROM cases b
          LEFT JOIN physio_packages bp ON bp.physio_package_id = b.physio_package_id
          WHERE b.addon_of = c.case_id AND b.bill_with_parent AND b.status <> 'cancelled') AS bundled_physio,
         /* แพ็กกายภาพเสริมทุกแพ็กของเคสนี้ — ทั้งที่เก็บเงินรวมและใบแยก (ผู้ใช้ขอ 10 พ.ย. 2569)
            หน้ารายการเคสโชว์ในแถวเดียวกับเคส Homecare แทนการแยกเป็นแถวของตัวเอง
            เฉพาะการแสดงผล — ยอดเงิน/การเก็บเงินยังใช้ bundled_physio ข้างบน (เฉพาะ bill_with_parent) เหมือนเดิม */
         /* COALESCE เป็น [] — json_agg ของศูนย์แถวคือ NULL แล้วหน้าเว็บตีความว่า "server รุ่นเก่า"
            ไปโชว์ข้อความแพ็กรวมใบ (bundled_physio) ในแถวแม่แทน ทั้งที่แพ็กนั้นขึ้นเป็นแถวของตัวเองอยู่แล้ว = เห็นซ้ำสองที่ */
         COALESCE((SELECT json_agg(json_build_object(
                   'case_id', a.case_id, 'status', a.status, 'fee', a.fee,
                   'start_date', a.start_date, 'end_date', a.end_date,
                   'bill_with_parent', a.bill_with_parent,
                   'name', ap.name, 'code', ap.code, 'sessions', ap.sessions * a.pkg_quantity, 'pkg_quantity', a.pkg_quantity,
                   'assigned_to', a.assigned_to, 'assigned_name', ae.first_name || ' ' || ae.last_name,
                   'pack_used_up', ${packUsedUpSql('a')})
                 ORDER BY a.created_at, a.case_id)
          FROM cases a
          LEFT JOIN physio_packages ap ON ap.physio_package_id = a.physio_package_id
          LEFT JOIN employees ae ON ae.employee_id = a.assigned_to
          /* กติกาเดียวกับ foldAddonsSql — แม่ยกเลิก / แพ็กยกเลิก / แพ็กยังเดินแต่แม่ปิดแล้ว = แพ็กเป็นแถวของตัวเอง
             ถ้ายังโชว์ที่แม่ด้วยจะเห็นซ้ำสองที่ */
          WHERE a.addon_of = c.case_id AND a.status <> 'cancelled' AND c.status <> 'cancelled'
            AND (c.status <> 'closed' OR a.status = 'closed')), '[]'::json) AS physio_addons,
         /* แพ็กที่จองย้ายไปรอบใหม่ของเคส Homecare (addon_next) — ป๊อปอัปบอก "จะย้ายไปรอบที่ N เมื่อรอบนั้นเริ่ม" */
         (SELECT n.round_no FROM cases n WHERE n.case_id = c.addon_next) AS addon_next_round,
         /* ใช้ครบแพ็กแล้ว — caseStage ฝั่งหน้าเว็บขึ้น "รอยืนยันปิดเคส" (ดู packUsedUpSql) */
         ${PACK_USED_UP_SQL} AS pack_used_up,
         ${PATIENT_LIVE}
  FROM cases c
  LEFT JOIN employees e           ON e.employee_id  = c.assigned_to
  LEFT JOIN customers cu          ON cu.customer_id = c.customer_id
  LEFT JOIN patients pt           ON pt.patient_id  = c.patient_id
  LEFT JOIN pkg_grades g          ON g.grade_id     = c.pkg_grade_id
  LEFT JOIN pkg_service_formats f ON f.format_id    = c.pkg_format_id
  LEFT JOIN physio_packages pp    ON pp.physio_package_id = c.physio_package_id
  LEFT JOIN pkg_rates r           ON r.format_id  = c.pkg_format_id
       AND r.grade_id IS NOT DISTINCT FROM c.pkg_grade_id
       AND r.staff_tier = c.pkg_staff_tier
`;

/**
 * ช่วงเวลาของเคส = เวลาที่เปิดเคส (created_at) — เกณฑ์เดียวที่ทำให้เคสหนึ่งใบอยู่ในเดือนเดียวเสมอ
 * created_at เก็บเป็น TEXT 'YYYY-MM-DD HH:MM:SS' จึงเทียบด้วย prefix ได้ตรงๆ
 * เลือกเดือนโดยไม่เลือกปีไม่มีความหมาย (เดือนพฤษภาคมของปีไหน?) จึงต้องมีปีก่อนเสมอ
 */
function periodFilter({ year, month } = {}, where, params) {
  if (!year) return;
  where.push('c.created_at LIKE :period');
  params.period = month ? `${year}-${month}%` : `${year}-%`;
}

/* ---------- เกณฑ์ "ของค้าง" ที่กระดิ่งนับ และหน้าเคสใช้เป็นตัวกรอง ----------
   เขียนที่เดียวแล้วใช้ทั้งใน list() และ alertCounts() ท้ายไฟล์ — สองที่นี้ต้องตรงกันเสมอ
   ไม่งั้นกระดิ่งบอก 1 เคส แต่กดเข้ามาเจอ 7 เคส แล้วคนจะเลิกเชื่อตัวเลขบนกระดิ่ง
   (เคยเป็นแบบนั้นจริง: overdue_close กับ closed_no_invoice ลิงก์ไปตัวกรองสถานะเฉยๆ
    ซึ่งกว้างกว่าเกณฑ์ที่นับ — วัดกับฐานจริงได้ 0→6 และ 1→7)

   ทุกก้อนอ้างตาราง cases ด้วยชื่อย่อ c จึงต้องใช้ในบริบทที่มี FROM cases c เท่านั้น */

/** เลยวันสิ้นสุดสัญญาแล้วแต่ยังไม่ปิดเคส — ยอดค่าจ้างยังไม่ถูกตรึง
    และออกใบแจ้งหนี้ตามกะที่ไปจริงไม่ได้จนกว่าจะปิด · ต้องส่งพารามิเตอร์ :today มาด้วย */
const OVERDUE_CLOSE_SQL = `
  c.status IN ('assigned', 'in_progress')
  AND c.end_date IS NOT NULL AND c.end_date < :today`;

/** สถานะตามวันที่ของเคสที่จับคู่แล้ว — ต้องตรงกับ caseStage ใน client/src/labels.js · ต้องส่ง :today
    รอเริ่ม = ยังไม่ถึงวันเริ่ม (ไม่ได้กรอกวันเริ่ม = รอเริ่ม จนกว่าจะมีกะแรกเช็คอินแล้วเคสเป็น in_progress)
    รอยืนยันปิดเคส = ถึงวันสิ้นสุดแล้ว (นับวันสิ้นสุดเองด้วย) · ที่เหลือ = กำลังให้บริการ
    COALESCE กัน NULL: วันเริ่มว่าง → ใช้สถานะใน DB ตัดสินแทน NOT (...) จะได้ไม่หลุดทั้งแถว */
const STAGE_PENDING_SQL = `COALESCE(c.start_date > :today, c.status = 'assigned')`;
/** ส่งนัดให้พาร์ทเนอร์แล้ว (นัดที่ยังไม่ยกเลิกมี partner_id) — เคสที่ยังไม่มีพนักงาน KIN จึงขึ้น "ส่งให้พาร์ทเนอร์" (11 ธ.ค. 2569)
    ไม่ใช่ "ยังไม่จับคู่พนักงาน" — ทั้งป้ายในตาราง ตัวกรอง และกระดิ่ง (ต้องตรงกับ caseStage ใน client/src/labels.js) */
const PARTNER_SENT_SQL = `EXISTS (SELECT 1 FROM case_visits pv
  WHERE pv.case_id = c.case_id AND pv.partner_id IS NOT NULL AND pv.status <> 'cancelled')`;
/* ใช้ครบแพ็กแล้ว (PACK_USED_UP_SQL) = รอยืนยันปิดเคส แม้ยังไม่ถึงวันสิ้นสุด — และชนะ "รอเริ่ม" (ใช้ครบแล้วย่อมไม่ใช่ยังไม่เริ่ม) */
const CASE_STAGE_SQL = {
  unassigned: `c.status = 'unassigned' AND NOT ${PARTNER_SENT_SQL}`,
  partner: `c.status = 'unassigned' AND ${PARTNER_SENT_SQL}`,
  pending_start: `c.status IN ('assigned', 'in_progress') AND ${STAGE_PENDING_SQL} AND NOT ${PACK_USED_UP_SQL}`,
  awaiting_close: `c.status IN ('assigned', 'in_progress') AND (${PACK_USED_UP_SQL}
    OR (NOT ${STAGE_PENDING_SQL} AND c.end_date IS NOT NULL AND c.end_date <= :today))`,
  active: `c.status IN ('assigned', 'in_progress') AND NOT ${STAGE_PENDING_SQL}
    AND (c.end_date IS NULL OR c.end_date > :today) AND NOT ${PACK_USED_UP_SQL}`,
};

/** ใช้ครบแพ็กแล้วแต่ยังไม่ปิดเคส — แถวในกระดิ่ง · เคสที่เลยวันสิ้นสุดไปแล้วนับใน OVERDUE_CLOSE_SQL แทน ไม่นับซ้ำ
    ต้องส่ง :today มาด้วย */
const PACK_DONE_SQL = `
  c.status IN ('assigned', 'in_progress') AND ${PACK_USED_UP_SQL}
  AND NOT (c.end_date IS NOT NULL AND c.end_date < :today)`;

/** ใกล้ครบกำหนด (ภายใน ENDING_SOON_DAYS วัน) และยังไม่ได้ต่อเคส — ถามลูกค้าว่าจะใช้บริการต่อไหม
    เลยวันสิ้นสุดไปแล้วอยู่ใน OVERDUE_CLOSE_SQL แทน ไม่นับซ้ำ · ต้องส่ง :today และ :soon มาด้วย */
export const ENDING_SOON_DAYS = 7;
const ENDING_SOON_SQL = `
  c.status IN ('assigned', 'in_progress')
  AND c.end_date IS NOT NULL AND c.end_date >= :today AND c.end_date <= :soon
  AND NOT EXISTS (SELECT 1 FROM cases r WHERE r.renewed_from = c.case_id AND r.status <> 'cancelled')`;

const soonTH = () => isoDateTH(new Date(Date.now() + ENDING_SOON_DAYS * 86_400_000));

/** เคสสายกายภาพบำบัด — ตัวกรองรายการเคสกับสรุปหน้าภาพรวมใช้เกณฑ์นี้ร่วมกัน (นับตรงกันเสมอ)
    เคสเก่าที่ยังไม่มี service_kind แต่ตั้งประเภทเคสเป็นกายภาพไว้ ก็นับเป็นกายภาพ
    (ต้องตรงกับ serviceKindOf ใน client/src/labels.js) · ใช้ COALESCE กัน NULL ทำให้ NOT (...) หลุดทั้งแถว */
const PHYSIO_CASE_SQL = `(COALESCE(c.service_kind, '') = 'physio' OR c.physio_package_id IS NOT NULL
  OR c.case_type = 'physiotherapy')`;

/** มีกะลงไว้แล้วแต่ยังไม่ตั้งค่าจ้างพนักงาน — ปล่อยค่าจ้างของเคสนี้ไม่ได้เลย
    เกณฑ์คือ "มีกะแล้ว" ไม่ใช่ทุกเคสที่ยังไม่ตั้ง เพราะเคสที่เพิ่งเปิดยังไม่ถึงเวลาต้องตั้ง */
const NO_STAFF_PAY_SQL = `
  c.staff_pay IS NULL
  AND c.status IN ('assigned', 'in_progress', 'closed')
  AND EXISTS (SELECT 1 FROM case_visits v WHERE v.case_id = c.case_id AND v.status <> 'cancelled')`;

/** ปิดเคสแล้วแต่ไม่มีใบแจ้งหนี้ที่ยังใช้งานอยู่ — งานเสร็จแล้วแต่ยังไม่ได้เก็บเงิน
    ไม่นับใบที่ยกเลิกไปแล้ว เพราะใบที่ยกเลิกเท่ากับยังไม่มีใบ */
/* แพ็กกายภาพที่เก็บเงินรวมในใบ Homecare (bill_with_parent) — เดิมถูกตัดออกจากรายการ/กระดิ่ง/สรุปทุกที่ (ตรวจ 11 พ.ย. 2569)
   ผลคือ: แพ็กที่ยังไม่มีนักกายภาพ/ยังไม่ตั้งค่าจ้าง/เลยกำหนดปิด ไม่ขึ้นกระดิ่งเลย
   และแพ็กที่ยังเดินแต่ Homecare ปิด/ยกเลิก/ถูกลบไปแล้ว หายจากรายการเคส (ไม่มีแถวของตัวเอง และแถวแม่ก็ไม่โชว์)
   ตอนนี้ใช้กติกาเดียวกับแพ็กใบแยก: รวมเข้าแถวแม่ด้วย foldAddonsSql · คิวงาน/กระดิ่งนับเป็นงานของตัวเอง
   ต่างกันแค่ "ปิดแล้วไม่มีใบ" — แพ็กที่ใบ Homecare เก็บเงินแทนอยู่ไม่นับ (ดู CLOSED_NO_INVOICE_SQL) */

/**
 * ตัวเลข "ปริมาณเคส" นับแพ็กกายภาพเสริมรวมกับเคส Homecare แม่ (ตรวจ 10 พ.ย. 2569 · ผู้ใช้ "ยึด homecare เป็นหลัก")
 * แพ็กหายเข้าแถวแม่เฉพาะเมื่อแม่ "อยู่ในชุดเดียวกัน" — ผ่านเงื่อนไข where ชุดเดียวกัน (ช่วงเวลา/ตัวกรอง) และยังไม่ยกเลิก
 * ไม่งั้นตัวกรองที่แม่ไม่ผ่านจะทำให้แพ็กหายไปทั้งที่ตรงเงื่อนไข (เช่น เดือนที่เปิดแพ็กแต่แม่เปิดเดือนก่อน)
 * ใช้ร่วมกันทั้งรายการเคส (list) และสรุปหน้าภาพรวม (summary) — ตัวเลขสองหน้านี้จึงตรงกันเสมอ
 * คิวงานทีละเคส (กระดิ่ง · ตัวกรองของค้าง · ยังไม่จับคู่) ไม่ใช้ตัวนี้ — แพ็กเป็นงานของตัวเอง
 * ซับคิวรีตั้งชื่อตาราง c ซ้ำ — ก้อนเงื่อนไขทุกก้อนอ้าง c. จึงผูกกับแถวแม่ในซับคิวรี ไม่ใช่แถวแพ็กข้างนอก
 */
/* รวมเมื่อ: แพ็กไม่ถูกยกเลิก และ (แม่ยังเดินอยู่ หรือ ปิดแล้วทั้งคู่) — ตรวจ 10 พ.ย. 2569
     แพ็กยกเลิก = แถวของตัวเอง (ในแถวแม่ไม่โชว์แพ็กยกเลิก ถ้ารวมก็หายไปทั้งสองที่)
     แพ็กยังเดินแต่แม่ปิดแล้ว (เช่น ต่อรอบ Homecare รายเดือน รอบเก่าปิด) = แถวของตัวเอง — ไม่งั้นงานที่ยังเดินไปซ่อนในแถวเคสที่ปิด
   ต้องตรงกับ physio_addons ใน SELECT_CASE และ groupAddons ฝั่งหน้าเว็บ (client/src/lib/caseAddons.js) */
const foldAddonsSql = (where) => {
  // ไม่มีตัวกรองอื่นเลย (รายการเคสทั้งหมด) — ห้ามต่อ "AND " ห้อยท้ายจน SQL พัง
  const same = where.length ? ` AND ${where.join(' AND ')}` : '';
  return `NOT COALESCE(c.status <> 'cancelled' AND (
  c.addon_of IN (SELECT c.case_id FROM cases c WHERE c.status NOT IN ('cancelled', 'closed')${same})
  OR (c.status = 'closed' AND c.addon_of IN (SELECT c.case_id FROM cases c WHERE c.status = 'closed'${same}))
), FALSE)`;
};

const CLOSED_NO_INVOICE_SQL = `
  c.status = 'closed'
  AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.case_id = c.case_id AND i.status <> 'cancelled')
  AND NOT ${bundleCoveredSql('c')}
  AND NOT ${prepaidCoveredSql('c')}`; /* เข้าระบบกลางทางที่ลูกค้าจ่ายครบนอกระบบแล้ว ไม่ต้องมีใบ */

export async function list({ q, status, case_type, service_kind, assigned_to, no_staff_pay, overdue_close, pack_done, closed_no_invoice, ending_soon, year, month, page, per_page, sort, order }) {
  await ensureAddonLink();
  await promoteDueAddons(); // คอร์สกายภาพที่จองย้ายรอบไว้ ถึงเวลาแล้วย้ายก่อนอ่าน (ดู addonLink.js)
  const where = [];
  const params = {};

  periodFilter({ year, month }, where, params);

  if (q) {
    where.push(`(
      c.case_id ILIKE :q OR c.title ILIKE :q OR c.client_name ILIKE :q OR c.client_phone ILIKE :q
      /* ค้นด้วยรหัสแพ็คเกจได้ (20 พ.ย. 2569) — EXISTS ไม่ใช่ JOIN เพราะ clause นี้ใช้กับ FROM cases c ตัวเดียว (ตัวนับ/ตัดหน้า) */
      OR EXISTS (SELECT 1 FROM physio_packages sp
                  WHERE sp.physio_package_id = c.physio_package_id AND sp.code ILIKE :q)
      OR EXISTS (SELECT 1 FROM pkg_rates sr
                  WHERE sr.format_id = c.pkg_format_id AND sr.grade_id IS NOT DISTINCT FROM c.pkg_grade_id
                    AND sr.staff_tier = c.pkg_staff_tier AND sr.code ILIKE :q)
    )`);
    params.q = `%${likeEscape(q)}%`;
  }
  if (CASE_STAGE_SQL[status]) {
    where.push(`(${CASE_STAGE_SQL[status]})`);
    params.today = isoDateTH(new Date());
  } else if (status) {
    where.push('c.status = :status');
    params.status = status;
  }
  if (case_type) {
    where.push('c.case_type = :case_type');
    params.case_type = case_type;
  }
  if (service_kind) {
    where.push(service_kind === 'physio' ? `(${PHYSIO_CASE_SQL})` : `NOT (${PHYSIO_CASE_SQL})`);
  }
  if (assigned_to) {
    where.push('c.assigned_to = :assigned_to');
    params.assigned_to = assigned_to;
  }
  /* ตัวกรอง "ของค้าง" — ปลายทางของแถวในกระดิ่ง ใช้ก้อนเกณฑ์เดียวกับที่ alertCounts() นับ
     ครอบวงเล็บทุกก้อน เพราะมันถูกต่อกันด้วย AND กับเงื่อนไขอื่นในรายการเดียวกัน */
  if (no_staff_pay) {
    where.push(`(${NO_STAFF_PAY_SQL})`);
  }
  if (overdue_close) {
    where.push(`(${OVERDUE_CLOSE_SQL})`);
    params.today = isoDateTH(new Date());
  }
  if (pack_done) {
    where.push(`(${PACK_DONE_SQL})`);
    params.today = isoDateTH(new Date());
  }
  if (closed_no_invoice) {
    where.push(`(${CLOSED_NO_INVOICE_SQL})`);
  }
  if (ending_soon) {
    where.push(`(${ENDING_SOON_SQL})`);
    params.today = isoDateTH(new Date());
    params.soon = soonTH();
  }

  /* แพ็กกายภาพเสริม (addon_of) ไปอยู่ในแถวของเคส Homecare แม่ ไม่ขึ้นเป็นแถวของตัวเอง (ผู้ใช้ขอ 10 พ.ย. 2569)
     กติกาเดียวกับสรุปหน้าภาพรวม (foldAddonsSql) — แม่ต้องอยู่ในรายการเดียวกันและยังไม่ยกเลิก
     คิวงานทีละเคสไม่รวมแถว (ตรวจ 10 พ.ย. 2569) — ตัวกรองของค้างจากกระดิ่ง (ยังไม่ตั้งค่าจ้าง · เลยกำหนดปิด · ปิดแล้วไม่มีใบ
     · ใกล้ครบกำหนด) และ "ยังไม่จับคู่พนักงาน": แพ็กเป็นงานของตัวเอง (ต้องหานักกายภาพ/ตั้งค่าจ้าง/ออกใบของมันเอง)
     ถ้าแม่กับแพ็กติดพร้อมกัน การรวมทำให้งานของแพ็กหาย และกระดิ่งนับ 2 แต่รายการเห็น 1 */
  const workQueue = Boolean(no_staff_pay || overdue_close || pack_done || closed_no_invoice || ending_soon || status === 'unassigned');
  if (!workQueue) where.push(foldAddonsSql(where));

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  // NULLS LAST — start_date/title ว่างได้ ถ้าไม่ใส่ การเรียงจากใหม่ไปเก่าจะเอาเคสที่ยังไม่ได้ระบุวันเริ่ม
  // ขึ้นก่อนเคสที่เริ่มจริง (ค่าปริยายของ Postgres คือ NULLS FIRST เมื่อเรียงจากมากไปน้อย)
  /* เลือกรหัสเคสของหน้านี้จากตาราง cases ก่อน แล้วค่อย JOIN พนักงาน/ลูกค้า/แพ็คเกจให้แค่ 20 แถวนั้น
     — เดิม JOIN ครบทุกเคสที่เข้าเงื่อนไขแล้วเรียงแถวกว้างทั้งก้อนก่อนตัด (6,000 เคส ≈ 40 ms · optimize 6 พ.ย. 2569)
     clause อ้างแค่ c (ตัวนับด้านบนใช้ FROM cases c ตัวเดียวกัน) และมี case_id ตัดสินลำดับเสมอ ผลจึงเหมือนเดิมทุกแถว
     = ANY(ARRAY(…)) ไม่ใช่ IN (…) — IN ให้ planner เลือก hash semi join ได้ ซึ่ง JOIN ครบทุกเคสก่อนแล้วค่อยจับคู่ (ช้ากว่าเดิมอีก)
     ARRAY(ซับคิวรี) ถูกคิดครั้งเดียวก่อน แล้วค้นด้วย PK แค่ 20 ตัว */
  const orderBy = `c.${sort} ${order.toUpperCase()} NULLS LAST, c.case_id ${order.toUpperCase()}`;
  // นับกับดึงหน้านี้ไม่ขึ้นต่อกัน — ยิงพร้อมกัน ประหยัดรอบไป-กลับฐานข้อมูลหนึ่งรอบ (ปรับความเร็ว 13 พ.ย. 2569)
  const [{ total }, rows] = await Promise.all([
    sql.one(`SELECT COUNT(*) AS total FROM cases c ${clause}`, params),
    sql.all(
      `${SELECT_CASE}
       WHERE c.case_id = ANY(ARRAY(
         SELECT c.case_id FROM cases c ${clause}
         ORDER BY ${orderBy}
         LIMIT :limit OFFSET :offset))
       ORDER BY ${orderBy}`,
      { ...params, limit: per_page, offset: (page - 1) * per_page },
    ),
  ]);

  const count = Number(total);
  return {
    data: rows,
    pagination: { page, per_page, total: count, total_pages: Math.ceil(count / per_page) || 1 },
  };
}

export function findById(caseId) {
  return ensureAddonLink()
    .then(() => promoteDueAddons())
    .then(() => sql.one(`${SELECT_CASE} WHERE c.case_id = :id`, { id: caseId }));
}

/**
 * เพิ่งผูกผู้ว่าจ้างให้ผู้รับบริการ -> เติมผู้ว่าจ้างคนนี้ให้เคสของผู้รับบริการรายนั้น "ที่ยังไม่มีผู้ว่าจ้าง"
 * แตะเฉพาะเคสที่ customer_id ว่าง — เคสที่มีผู้จ่ายของตัวเองอยู่แล้วไม่ทับ (ผู้จ่ายอาจเป็นคนละคน)
 * คืนเคส (แบบเต็ม พร้อม join บริการ) ที่ถูกแก้ ให้ผู้เรียกเอาไป sync ใบแจ้งหนี้ต่อ
 */
export async function backfillCustomerForPatient(patientId, customerId) {
  const rows = await sql.all(
    `UPDATE cases SET customer_id = :customer_id, updated_at = ${NOW}
     WHERE patient_id = :patient_id AND customer_id IS NULL
     RETURNING case_id`,
    { patient_id: patientId, customer_id: customerId },
  );
  return Promise.all(rows.map((r) => findById(r.case_id)));
}

/**
 * เคสของพนักงานภาคสนาม = เป็นผู้รับผิดชอบหลัก หรือมีกะ (case_visits.assigned_to) ในเคสนั้น
 * ครอบทั้งสองแบบเพราะระบบกะให้คนที่ไม่ใช่หัวหน้าเคสไปทำกะได้ ก็ต้องเห็นเคสนั้นด้วย
 */
export async function listForEmployee(employeeId) {
  await ensureAddonLink();
  await promoteDueAddons();
  return sql.all(
    `${SELECT_CASE}
     WHERE ((c.assigned_to = :id
             OR EXISTS (SELECT 1 FROM case_team t WHERE t.case_id = c.case_id AND t.employee_id = :id))
            AND ${ROLE_STILL_OPEN})
        /* ไม่นับกะที่ยกเลิก และนับย้อนหลังแค่ในหน้าต่างเวลาเดียวกับ hasFieldAccess
           ไม่งั้นรายการจะโชว์เคสที่เปิดเข้าไปแล้วได้ 404 (หรือกลับกัน ซ่อนเคสที่ยังเปิดได้) */
        OR EXISTS (SELECT 1 FROM case_visits v
                   WHERE v.case_id = c.case_id AND v.assigned_to = :id AND v.status <> 'cancelled'
                     AND v.visit_date >= to_char(now() AT TIME ZONE 'Asia/Bangkok' - make_interval(days => ${PARTNER_AWARE_WINDOW(':id')}), 'YYYY-MM-DD'))
     ORDER BY c.case_id DESC`,
    { id: employeeId, window: FIELD_ACCESS_WINDOW_DAYS, partner_window: PARTNER_ACCESS_WINDOW_DAYS },
  );
}

/**
 * เขตกั้นเวลาของ "เคยมีกะในเคส" — 30 วันนับจากวันนี้ (กะในอนาคตผ่านเสมอ เพราะ visit_date ยัง >= เส้นนี้)
 *
 * ค่ากลางค่าเดียวของทั้งระบบ ใช้ทั้งรายการเคส · รายละเอียดเคส · รายงานอาการ/รูปแผล · แชทญาติ
 * เดิมมีแต่แชทญาติที่กั้น ส่วนเส้น "รายงานอาการ + รูปแผล" เปิดตลอดกาล (ตรวจรอบ 7) ซึ่งกลับหัวกลับหาง
 * เพราะบันทึกทางการแพทย์อ่อนไหวกว่าข้อความแชทเสียอีก — ผู้ดูแลที่ไปแทนเวรกะเดียวเมื่อหลายเดือนก่อน
 * ไม่ควรอ่านรายงานทุกใบของเคสนั้นต่อไปได้ไม่สิ้นสุด รวมใบที่เขียนขึ้นหลังเขาออกไปแล้ว
 */
export const FIELD_ACCESS_WINDOW_DAYS = 30;

/**
 * พนักงานของพาร์ทเนอร์ (partners/ · 21 พ.ย. 2569) — เห็นเคสเฉพาะช่วงที่มีกะ: ตั้งแต่ได้รับกะจนถึง 3 วันหลังวันกะ
 * (เผื่อส่งรายงานตกค้าง) ไม่ใช่ 30 วันแบบพนักงาน KIN · เขาไม่เคยเป็นผู้รับผิดชอบ/ทีมของเคส (ensureAssignable กันไว้)
 */
export const PARTNER_ACCESS_WINDOW_DAYS = 3;
/** จำนวนวันย้อนหลังของคนนี้ — พนักงานพาร์ทเนอร์ได้ :partner_window ที่เหลือได้ :window (ผู้เรียกส่งทั้งสองพารามิเตอร์) */
const PARTNER_AWARE_WINDOW = (who) => `(CASE WHEN EXISTS (SELECT 1 FROM employees pe WHERE pe.employee_id = ${who} AND pe.partner_id IS NOT NULL)
  THEN CAST(:partner_window AS int) ELSE CAST(:window AS int) END)`;
/** ไม่ใช่คนของพาร์ทเนอร์ — ใช้กรองการแบ่งค่าจ้างของเคส (บริษัทพาร์ทเนอร์ได้เป็นรายครั้งแยกต่างหาก) */
const notPartnerStaff = (col) => `NOT EXISTS (SELECT 1 FROM employees pe WHERE pe.employee_id = ${col} AND pe.partner_id IS NOT NULL)`;
/** เจ้าของกะในตาราง/ปฏิทิน — กะที่ยังไม่ระบุคนตกเป็นของผู้รับผิดชอบเคส ยกเว้นกะที่ส่งให้พาร์ทเนอร์ */
const VISIT_OWNER = `(CASE WHEN v.partner_id IS NOT NULL THEN v.assigned_to ELSE COALESCE(v.assigned_to, c.assigned_to) END)`;

/**
 * ผู้รับผิดชอบหลัก/คนในทีม เข้าเคสได้ระหว่างเคสยังเปิด + อีก 30 วันหลังปิด/ยกเลิก (ตรวจรอบ 6 พ.ย. 2569)
 * เดิมสองทางนี้ผ่านตลอดกาล — คนที่ดูแลเคสที่จบไปเมื่อปีก่อนยังเปิดเบอร์ ที่อยู่ ประวัติการรักษา
 * รูปแผล และแชทญาติได้อยู่ · 30 วันเท่ากับทางกะ พอให้เขียนรายงานตกค้าง/ตอบญาติหลังปิดเคส
 * ใช้ :window ตัวเดียวกับเงื่อนไขกะ (ผู้เรียกต้องส่งพารามิเตอร์ window มาด้วย)
 */
const ROLE_STILL_OPEN = `(c.status NOT IN ('closed', 'cancelled')
  OR LEFT(COALESCE(c.closed_at, c.cancelled_at, c.updated_at), 10)
     >= to_char(now() AT TIME ZONE 'Asia/Bangkok' - make_interval(days => :window), 'YYYY-MM-DD'))`;

/**
 * พนักงานภาคสนามเข้าถึงเคสนี้ได้ไหม (ผู้รับผิดชอบหลัก / อยู่ในทีม / มีกะในเคส) — ใช้กันดูเคสคนอื่น
 *
 * windowDays: นับเฉพาะกะที่เกิดภายใน N วันล่าสุด · ไม่ใส่ = ใช้ค่ากลาง FIELD_ACCESS_WINDOW_DAYS
 * (ส่ง null มาเองเท่านั้นจึงจะไม่จำกัดเวลา — ตอนนี้ไม่มีเส้นไหนใช้ ตั้งใจให้ "ปลอดภัยไว้ก่อน" เป็นค่าตั้งต้น)
 * เหตุผลที่ต้องมีหน้าต่างเวลา: คนที่ถูกสลับออกจากเคสหรือลาออกไปแล้วไม่ควรอ่านข้อมูลสุขภาพ
 * และข้อความของครอบครัวผู้รับบริการต่อไปได้ไม่สิ้นสุด เพียงเพราะเคยมีกะหนึ่งกะเมื่อปีก่อน
 * (ผู้รับผิดชอบหลักและคนในทีมยังผ่านตามเดิม เพราะสองอย่างนั้นคือ "สถานะปัจจุบัน" ที่แอดมินถอดออกได้)
 */
export async function hasFieldAccess(employeeId, caseId, { windowDays = FIELD_ACCESS_WINDOW_DAYS } = {}) {
  const days = Number.isFinite(Number(windowDays)) && Number(windowDays) > 0 ? Math.trunc(Number(windowDays)) : null;
  const row = await sql.one(
    `SELECT 1 FROM cases c
     WHERE c.case_id = :cid
       AND (((c.assigned_to = :eid
              OR EXISTS (SELECT 1 FROM case_team t WHERE t.case_id = c.case_id AND t.employee_id = :eid))
             AND ${ROLE_STILL_OPEN})
            /* กะที่ถูกยกเลิก = งานที่ไม่ได้เกิดขึ้น จึงไม่ควรเป็นใบเบิกทางให้อ่านประวัติการรักษา
               ที่อยู่ และข้อมูลสุขภาพของผู้รับบริการรายนั้นต่อไปตลอดกาล (เคสถูกยกเลิกทั้งใบก็เข้าข่ายเดียวกัน) */
            OR EXISTS (SELECT 1 FROM case_visits v
                       WHERE v.case_id = c.case_id AND v.assigned_to = :eid
                         AND v.status <> 'cancelled'${
                           days
                             ? `
                         AND v.visit_date >= to_char(now() AT TIME ZONE 'Asia/Bangkok' - make_interval(days => LEAST(${days}, ${PARTNER_AWARE_WINDOW(':eid')})), 'YYYY-MM-DD')`
                             : ''
                         }))`,
    { cid: caseId, eid: employeeId, window: days ?? FIELD_ACCESS_WINDOW_DAYS, partner_window: PARTNER_ACCESS_WINDOW_DAYS },
  );
  return Boolean(row);
}

/**
 * เคสหนึ่งใบใช้ได้สายเดียว — เลือกสายไหนก็ล้างของอีกสายทิ้ง
 * ล้างให้แทนการปฏิเสธ เพราะการสลับสายคือการกระทำปกติของผู้ใช้ ไม่ใช่ความผิดพลาด
 * (ถ้าไม่ล้าง เคสที่เคยเป็น Homecare แล้วเปลี่ยนเป็นกายภาพ จะค้างเรทเก่าไว้แล้วโชว์บริการซ้อนกันสองอัน)
 * ไม่ส่ง service_kind มาเลย = ของเก่าก่อนมีสองสาย ปล่อยผ่านตามเดิม
 */
function clearUnusedKind(input) {
  if (!('service_kind' in input)) return input;

  // ธงภาษาอังกฤษ (pkg_english) ใช้ได้ทั้งสองสาย — กายภาพบวกค่าภาษาตามแพ็คเกจ (physio_packages.english_fee)
  const HOMECARE = { pkg_grade_id: null, pkg_format_id: null, pkg_staff_tier: null };
  if (input.service_kind === 'physio') return { ...input, ...HOMECARE };
  if (input.service_kind === 'homecare') return { ...input, physio_package_id: null };
  return { ...input, ...HOMECARE, pkg_english: false, physio_package_id: null }; // ไม่ระบุสาย = ล้างทั้งคู่
}

/**
 * ค่าจ้างพนักงานตามแพ็คเกจ/เรทที่เคสเลือกไว้ — คืน null ถ้าไม่ได้เลือกบริการ หรือบริการนั้นยังไม่ตั้งค่าจ้าง
 *
 * หาที่ server ไม่รอให้หน้าเว็บส่งมา เพราะเป็นตัวเลขที่กลายเป็นรายได้ของพนักงาน
 * ปล่อยให้ client เป็นคนคัดลอก แล้ววันหนึ่งหน้าเว็บเวอร์ชันเก่า/หน้าอื่นเรียก API ตรงๆ เคสจะไม่มีค่าจ้างเงียบๆ
 */
/**
 * แพ็กกายภาพที่ "เพิ่งเลือกเข้ามา" ต้องมีจริงและยังเปิดขายอยู่ (ตรวจรอบ 15)
 *
 * หน้าเว็บโชว์เฉพาะแพ็กที่ active แต่ API รับรหัสอะไรก็ได้ — เปิดเคสด้วยแพ็กที่เลิกขายไปแล้ว
 * หรือรหัสที่ไม่มีอยู่ ได้ 201 เงียบ ๆ แล้วเคสไม่มีค่าจ้างพนักงานเลย (payFromService คืน null)
 * เช็คเฉพาะตอนที่ input ส่ง physio_package_id มาเอง — เคสเก่าที่แพ็กถูกปิดขายทีหลัง
 * ต้องแก้ข้อมูลอื่นได้ตามปกติ ไม่ใช่ล็อกทั้งเคส
 */
async function assertPhysioPackageUsable(input, db = sql, { allowInactive = false } = {}) {
  if (!('physio_package_id' in input) || !input.physio_package_id) return;
  const p = await db.one(
    'SELECT name, active FROM physio_packages WHERE physio_package_id = :id',
    { id: input.physio_package_id },
  );
  if (!p) throw new ApiError(400, `ไม่พบแพ็คเกจกายภาพรหัส ${input.physio_package_id}`);
  /* เคสที่เข้าระบบกลางทาง: ลูกค้าซื้อแพ็กไว้ก่อนที่แพ็กจะปิดขาย — ต้องเลือกแพ็กเดิมตามจริงได้ (19 พ.ย. 2569) */
  if (!p.active && !allowInactive) {
    throw new ApiError(409, `แพ็ก "${p.name}" ปิดขายแล้ว เลือกใช้กับเคสใหม่ไม่ได้ — เลือกแพ็กที่ยังเปิดขายอยู่`);
  }
}

/* ค่าจ้างของแพ็ก/เรทเป็น "ต่อแพ็ก" — ซื้อหลายแพ็ก (รายเดือน × 2) พนักงานทำงานหลายเท่า ค่าจ้างของเคสจึงคูณตาม (17 พ.ย. 2569) */
async function payFromService(input, db = sql) {
  const pay = await payPerPack(input, db);
  return pay == null ? null : Math.round(Number(pay) * packQty(input) * 100) / 100;
}

async function payPerPack(input, db) {
  if (input.physio_package_id) {
    const p = await db.one(
      'SELECT staff_pay FROM physio_packages WHERE physio_package_id = :id',
      { id: input.physio_package_id },
    );
    return p?.staff_pay ?? null;
  }

  if (input.pkg_format_id && input.pkg_staff_tier) {
    const r = await db.one(
      `SELECT staff_pay FROM pkg_rates
       WHERE format_id = :format_id
         AND grade_id IS NOT DISTINCT FROM :grade_id
         AND staff_tier = :staff_tier`,
      {
        format_id: input.pkg_format_id,
        grade_id: input.pkg_grade_id ?? null,
        staff_tier: input.pkg_staff_tier,
      },
    );
    return r?.staff_pay ?? null;
  }

  return null;
}

/* ---------- เคสที่เข้าระบบกลางทาง (ยอดยกมา · 19 พ.ย. 2569) ---------- */
const CARRY_FIELDS = ['carried_used', 'carried_paid', 'carried_staff_paid'];
const carryNumber = (f, v) => {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return f === 'carried_used' ? Math.trunc(n) : Math.round(n * 100) / 100;
};

/** ยอดยกมาที่จะเขียนลงเคส — ไม่ติ๊ก "เริ่มก่อนเข้าระบบ" = ล้างเป็น 0 ทั้งหมด (ฟอร์มค้างตัวเลขไว้ก็ไม่หลุดเข้าไป) */
function normalizeCarry(target, source, joined) {
  target.joined_midway = Boolean(joined);
  for (const f of CARRY_FIELDS) target[f] = joined ? carryNumber(f, source[f]) : 0;
}

/** เพดานของแพ็กที่เคสเลือก (ครั้ง/วัน × จำนวนแพ็ก) — null = ไม่มีเพดาน (รายวัน · ยังไม่เลือกแพ็ก) */
async function packCap(db, s) {
  const qty = packQty(s);
  if (s.physio_package_id) {
    const p = await db.one('SELECT sessions FROM physio_packages WHERE physio_package_id = :id', { id: s.physio_package_id });
    return p?.sessions ? { cap: Number(p.sessions) * qty, unit: 'ครั้ง' } : null;
  }
  if (s.pkg_format_id) {
    const f = await db.one('SELECT days FROM pkg_service_formats WHERE format_id = :id', { id: s.pkg_format_id });
    return f?.days ? { cap: Number(f.days) * qty, unit: 'วัน' } : null;
  }
  return null;
}

/**
 * ยอดยกมาต้องไม่เกินของที่ซื้อ — ใช้ไปแล้วไม่เกินแพ็ก · ลูกค้าจ่ายแล้วไม่เกินราคา · ค่าจ้างที่จ่ายแล้วไม่เกินค่าจ้างของเคส
 * s = แถวเคสหลังรวมค่าใหม่แล้ว (ต้องมีราคาที่จดไว้/fee/staff_pay ชุดสุดท้าย) · ต้องเรียก ensureFormatDays ก่อนเปิดทรานแซกชัน
 */
async function assertCarry(db, s) {
  if (!s.joined_midway) return;
  const bad = (field, message) => { throw new ApiError(400, message, [{ field, message }]); };
  const cap = await packCap(db, s);
  if (cap && Number(s.carried_used) > cap.cap) {
    bad('carried_used', `ใช้ไปแล้วเกินแพ็กเกจ — แพ็กนี้มี ${cap.cap} ${cap.unit}`);
  }
  const price = s.service_customer_price_snapshot ?? s.fee;
  if (price != null && Number(s.carried_paid) > Number(price) + 0.005) {
    bad('carried_paid', `ยอดที่ลูกค้าชำระแล้วเกินค่าบริการของเคส (${Number(price).toLocaleString('th-TH')} บาท)`);
  }
  if (s.staff_pay != null && Number(s.carried_staff_paid) > Number(s.staff_pay) + 0.005) {
    bad('carried_staff_paid', `ค่าจ้างที่จ่ายไปแล้วเกินค่าจ้างของเคส (${Number(s.staff_pay).toLocaleString('th-TH')} บาท)`);
  }
}

/** ข้อความประวัติตอนเปิดเคสกลางทาง — ไม่ใส่ตัวเลขค่าจ้าง (ประวัติเคสเปิดให้ HR อ่าน) */
async function carryLogText(db, s) {
  const cap = await packCap(db, s);
  return [
    `เข้าระบบกลางทาง — ใช้ไปแล้ว ${s.carried_used}${cap ? ` / ${cap.cap} ${cap.unit}` : ''}`,
    `ลูกค้าชำระแล้วก่อนเข้าระบบ ${Number(s.carried_paid).toLocaleString('th-TH')} บาท`,
    Number(s.carried_staff_paid) > 0 && 'จดค่าจ้างที่จ่ายพนักงานนอกระบบไว้แล้ว',
  ].filter(Boolean).join(' · ');
}

const PAY_SERVICE_FIELDS = [
  'service_kind',
  'pkg_grade_id',
  'pkg_format_id',
  'pkg_staff_tier',
  'physio_package_id',
  'pkg_quantity', // เปลี่ยนจำนวนแพ็ก = ค่าจ้างตามแพ็กเปลี่ยน
];

/**
 * ตัดสินว่าตอน PATCH ต้องเก็บค่าจ้างเดิม ใช้ตัวเลขที่ manager ส่ง หรือดึงจากบริการใหม่
 *
 * หน้า HR ส่งฟอร์มเต็มแต่ไม่มี staff_pay จึงห้ามดูแค่ว่า payload มีคีย์บริการหรือไม่ —
 * ต้องเทียบกับแถวปัจจุบันจริง ไม่งั้นแก้หมายเหตุอย่างเดียวก็ทับค่าจ้างพิเศษของ manager ได้
 */
export function staffPayUpdateMode(current, input) {
  if (Object.prototype.hasOwnProperty.call(input, 'staff_pay')) {
    return input.staff_pay == null ? 'service' : 'explicit';
  }

  const serviceChanged = PAY_SERVICE_FIELDS.some(
    (field) =>
      Object.prototype.hasOwnProperty.call(input, field) &&
      (field === 'pkg_quantity'
        ? packQty(current) !== packQty(input) // ว่าง = 1 — ฟอร์มที่ส่ง null มาไม่นับเป็นการเปลี่ยน
        : String(current?.[field] ?? '') !== String(input[field] ?? '')),
  );
  return serviceChanged ? 'service' : 'preserve';
}

/**
 * ยอดค่าจ้างใหม่ต้องไม่ต่ำกว่าเงินที่ปล่อยออกจากเคสไปแล้ว
 * เทียบที่ความละเอียดสตางค์แบบเดียวกับ releasePay เพื่อไม่ให้ floating point ทำให้ยอดเท่ากันดูเหมือนต่ำกว่า
 */
export function assessStaffPayUpdate(targetStaffPay, releasedAmount) {
  const money = (n) => Math.round(Number(n) * 100) / 100;
  const released = money(releasedAmount ?? 0);
  // คืนค่าที่ normalize แล้วไปเขียนด้วย ไม่ใช่ใช้ค่าปัดตอนเทียบแต่ปล่อยค่าดิบที่ต่ำกว่า released ลง DB
  const staff_pay = targetStaffPay == null ? null : money(targetStaffPay);

  if (released > 0 && (staff_pay == null || staff_pay < released)) {
    return { reason: 'below_released', staff_pay, released };
  }
  return { staff_pay, released };
}

/**
 * เตรียม staff_pay สำหรับ PATCH ภายใต้ transaction เดียวกับ UPDATE
 *
 * ล็อกแถว cases ก่อนเสมอให้ใช้ลำดับเดียวกับ releasePay; จากนั้น SUM จะเห็น payout ที่คำขอก่อนหน้า
 * commit แล้ว และคำขอปล่อยเงินใหม่ของเคสเดียวกันต้องรอจน UPDATE นี้ commit/rollback ก่อน
 */
export async function staffPayUpdateForTransaction(tx, caseId, input) {
  const current = await tx.one('SELECT * FROM cases WHERE case_id = :id FOR UPDATE', { id: caseId });
  if (!current) throw new ApiError(404, `ไม่พบเคสรหัส ${caseCode(caseId)}`);

  await assertPhysioPackageUsable(input, tx, { allowInactive: Boolean(input.joined_midway ?? current.joined_midway) });

  const mode = staffPayUpdateMode(current, input);
  if (mode === 'preserve') return { current, mode, staff_pay: current.staff_pay };

  const targetStaffPay =
    mode === 'service'
      ? await payFromService({ ...current, ...input }, tx)
      : input.staff_pay;
  const { released: releasedInSystem } = await tx.one(
    'SELECT COALESCE(SUM(amount), 0) AS released FROM case_payouts WHERE case_id = :id',
    { id: caseId },
  );
  /* ค่าจ้างที่จ่ายพนักงานไปแล้วนอกระบบ (เคสกลางทาง) นับเป็นยอดที่จ่ายไปแล้วด้วย — ลดค่าจ้างต่ำกว่านั้นไม่ได้ */
  const outside = 'carried_staff_paid' in input && (input.joined_midway ?? current.joined_midway)
    ? carryNumber('carried_staff_paid', input.carried_staff_paid)
    : Number(current.carried_staff_paid ?? 0);
  const released = Number(releasedInSystem) + outside;
  const assessment = assessStaffPayUpdate(targetStaffPay, released);
  if (assessment.reason === 'below_released') {
    throw new ApiError(
      409,
      `กำหนดค่าจ้างต่ำกว่ายอดที่ปล่อยไปแล้วไม่ได้ — ปล่อยไปแล้ว ${assessment.released.toLocaleString('th-TH')} บาท`,
    );
  }

  return { current, mode, ...assessment };
}

// ---------- ประวัติการทำรายการ (case_events) ----------

/**
 * บันทึกหนึ่งบรรทัดลงประวัติของเคส — เรียกใน transaction เดียวกับการเปลี่ยนแปลงเสมอ
 * ไม่งั้นจะเกิดเคสที่เปลี่ยนสถานะสำเร็จแต่ประวัติหาย (หรือกลับกัน) แล้วไล่ย้อนไม่ได้
 *
 * actor = req.user จาก session — ไม่รับชื่อผู้ทำรายการจาก body เด็ดขาด
 * ไม่มี actor (เช่นงานที่ระบบทำเอง) ก็บันทึกได้ ช่องผู้ทำรายการจะว่าง
 */
function logEvent(tx, caseId, event, detail, actor) {
  return tx.run(
    `INSERT INTO case_events (case_id, event, detail, actor_id, actor_name)
     VALUES (:case_id, :event, :detail, :actor_id, :actor_name)`,
    {
      case_id: caseId,
      event,
      detail: detail ?? null,
      actor_id: actor?.employee_id ?? null,
      actor_name: actor?.name ?? null,
    },
  );
}

/** ประวัติของเคสหนึ่งใบ — ใหม่สุดอยู่บน (คนเปิดดูอยากรู้ว่าเพิ่งเกิดอะไร) */
export function listEvents(caseId) {
  return sql.all(
    `SELECT event_id, event, detail, actor_id, actor_name, created_at
     FROM case_events WHERE case_id = :id
     ORDER BY event_id DESC`,
    { id: caseId },
  );
}

/** ชื่อเต็มของพนักงาน (null ถ้าหาไม่เจอ/ถูกลบไปแล้ว) */
async function staffName(tx, employeeId) {
  if (!employeeId) return null;
  const e = await tx.one(
    'SELECT first_name, last_name FROM employees WHERE employee_id = :id',
    { id: employeeId },
  );
  return e ? `${e.first_name} ${e.last_name}` : null;
}

/** ชื่อเต็ม + รหัส ไว้เขียนลงข้อความประวัติให้อ่านรู้เรื่องโดยไม่ต้อง join ตอนอ่าน */
async function staffLabel(tx, employeeId) {
  if (!employeeId) return null;
  const name = await staffName(tx, employeeId);
  return name ? `${name} (${employeeId})` : employeeId;
}

/**
 * ประเภทเคส (คอลัมน์ case_type) — ไม่มีให้เลือกในหน้าเว็บแล้ว ระบบตั้งให้จากประเภทบริการ
 *
 * ยังต้องเก็บค่าไว้ เพราะเป็นตัวเลือกแบบบันทึกของพนักงาน (client/src/lib/dailyCare.js):
 *   กายภาพบำบัด → 'physiotherapy' = แบบบันทึกการรักษากายภาพ
 *   Homecare / ยังไม่ระบุบริการ → 'elderly_care' = แบบบันทึกการดูแลประจำวัน (ฟอร์มเต็ม)
 * เคสเก่าที่ตั้งประเภทไว้เอง (ทำแผล/เฝ้าไข้ ฯลฯ) คงค่าเดิม — แบบบันทึกของเคสเหล่านั้นจึงไม่เปลี่ยน
 */
const isPhysioService = (s) => s.service_kind === 'physio' || s.physio_package_id != null;
const caseTypeForService = (s) => (isPhysioService(s) ? 'physiotherapy' : 'elderly_care');
/** สายกายภาพจริงของเคส — เคสเก่าที่ยังไม่มี service_kind ใช้ประเภทเคสที่ตั้งไว้ (เกณฑ์เดียวกับ serviceKindOf ฝั่งหน้าเว็บ) */
const isPhysioCase = (s) => isPhysioService(s) || (!s.service_kind && s.case_type === 'physiotherapy');

export async function create(rawInput, actor) {
  await ensureCasePriceSnapshots();
  await ensureAddonLink();
  await ensureFormatDays(); // ตรวจยอดยกมากับจำนวนวันของรูปแบบ Homecare (ALTER นอกทรานแซกชัน)
  const input = clearUnusedKind(rawInput);
  return transaction(async (tx) => {
    if (input.addon_of && input.renewed_from) {
      throw new ApiError(400, 'ต่อเคสกับเพิ่มแพ็กกายภาพเสริมทำพร้อมกันในใบเดียวไม่ได้');
    }
    /* ต่อเคส — ล็อกเคสรอบก่อนไว้ก่อนเช็ค เพื่อให้กดต่อพร้อมกันสองครั้งได้รอบใหม่แค่ใบเดียว
       (คำขอที่สองรอจนคำขอแรก commit แล้วจะเห็นรอบที่เพิ่งสร้าง) */
    const prev = input.renewed_from ? await renewalSource(tx, input.renewed_from) : null;
    // แพ็กกายภาพเสริมของเคส Homecare — ต่อรอบแพ็กเสริมแล้วรอบใหม่ยังผูกเคส Homecare เดิม (ถ้ายังให้บริการอยู่)
    const inherited = input.addon_of ? null : await inheritedAddonParent(tx, prev, input);
    const addonOf = input.addon_of
      ? (await addonParent(tx, input.addon_of, input)).case_id
      : inherited.parent;
    /* รอบ Homecare ถัดไปที่ต่อไว้แล้ว — แพ็กจองย้ายตามไปด้วย (ไม่งั้นค้างอยู่รอบเก่าเมื่อรอบใหม่เริ่ม · 11 พ.ย. 2569)
       ทั้งต่อรอบแพ็ก และเปิดแพ็กใหม่จากเคส Homecare ที่ต่อรอบไว้แล้ว · แพ็กรวมใบไม่จอง (บรรทัดเงินอยู่ในใบรอบนี้) */
    const addonNext = inherited
      ? inherited.next
      : input.bill_with_parent ? null : (await currentAddonRound(tx, addonOf)).next;

    // รหัสเคส = รหัสผู้รับบริการ (ดู caseCode.js) · ยังไม่มีแฟ้มผู้รับบริการ = รหัสชั่วคราว CASE-xxxx
    const caseId = input.patient_id ? await caseIdForPatient(tx, input.patient_id) : await nextCaseId(tx);
    const values = { case_id: caseId };
    for (const col of COLUMNS) values[col] = input[col] ?? null;
    values.case_type = input.case_type ?? caseTypeForService(input);
    values.renewed_from = prev?.case_id ?? null;
    values.round_no = prev ? prev.round_no + 1 : 1;
    values.addon_of = addonOf;
    values.addon_next = addonNext;
    if (addonOf) values.service_kind = 'physio'; // ส่งมาแค่แพ็คเกจ (ไม่ระบุสาย) ก็เป็นเคสกายภาพ
    /* เก็บเงินรวมในใบของเคส Homecare — ขอได้เฉพาะตอนเพิ่มแพ็กเสริมตรงๆ (ไม่ใช่รอบต่อของแพ็กเสริม
       ซึ่งใบ Homecare ออกไปนานแล้ว) · route ตรวจต่อว่าใบ Homecare ยังรับบรรทัดเพิ่มได้จริง ไม่ได้ = ออกใบแยก */
    values.bill_with_parent = Boolean(input.addon_of && input.bill_with_parent);
    // รู้แค่ผู้ว่าจ้าง ยังไม่รู้ชื่อผู้รับบริการ (schema บังคับให้มีอย่างใดอย่างหนึ่งแล้ว)
    if (!values.client_name) values.client_name = PATIENT_PENDING;
    values.pkg_english = input.pkg_english ?? false; // คอลัมน์ NOT NULL — ไม่ส่งมา = ไม่ได้ขอภาษาอังกฤษ
    values.pkg_quantity = packQty(input); // NOT NULL — ไม่ส่งมา = ซื้อแพ็กเดียว
    normalizeCarry(values, input, input.joined_midway); // NOT NULL ทั้งชุด · ไม่ติ๊กกลางทาง = 0
    // node-postgres แปลง array เป็น array ของ Postgres ไม่ใช่ JSON — ต้อง stringify เองก่อนลงคอลัมน์ JSONB
    // หัตถการได้ VN ของตัวเองตั้งแต่บันทึก (เคสใหม่ = เลขใหม่ทุกบรรทัด รวมที่คัดลอกมาจากรอบก่อน)
    values.addons = JSON.stringify(await withProcedureNumbers(tx, input.addons));

    await assertPhysioPackageUsable(input, tx, { allowInactive: values.joined_midway });

    // ไม่ได้ส่งค่าจ้างมา = ใช้ของแพ็คเกจ · ส่งตัวเลขมาเอง (รวม 0) = เคารพตามนั้น
    if (values.staff_pay == null) values.staff_pay = await payFromService(input, tx);
    const priceSnapshot = await servicePriceSnapshot(tx, values);
    values.service_list_price_snapshot = priceSnapshot.list;
    values.service_customer_price_snapshot = priceSnapshot.customer;
    await assertCarry(tx, values);

    // ไม่มีช่องกรอกชื่อเคสแล้ว — ปกติหน้าเว็บส่งชื่อที่ประกอบจากแพ็คเกจ+ผู้รับบริการมาให้
    // ถ้าเรียก API ตรงๆ โดยไม่ส่ง title มา ใช้ชื่อผู้รับบริการแทน เพื่อไม่ให้ชน NOT NULL
    if (!values.title) {
      // ยังไม่รู้ชื่อผู้รับบริการ = ตั้งชื่อเคสตามผู้ว่าจ้างแทน (ชื่อเคสไปขึ้นในใบแจ้งหนี้ด้วย ห้ามเป็นคำแทนชื่อ)
      const payer = values.client_name === PATIENT_PENDING && values.customer_id
        ? await tx.one('SELECT name FROM customers WHERE customer_id = :id', { id: values.customer_id })
        : null;
      values.title = payer?.name ?? values.client_name;
    }

    // จับคู่พนักงานมาตั้งแต่ต้นก็ได้ — สถานะต้องตรงกับความจริงเสมอ
    values.assigned_to = input.assigned_to || null;
    values.status = values.assigned_to ? 'assigned' : 'unassigned';

    // ตัดสินใจใน JS ไม่ใช้ CASE WHEN ใน SQL — Postgres เดาชนิดข้อมูลของพารามิเตอร์ที่อยู่ใน CASE ไม่ได้
    const assignedAt = values.assigned_to ? NOW : 'NULL';

    await tx.one(
      `INSERT INTO cases (case_id, status, assigned_to, assigned_at, renewed_from, round_no, addon_of, addon_next, bill_with_parent,
                          service_list_price_snapshot, service_customer_price_snapshot, ${COLUMNS.join(', ')})
       VALUES (:case_id, :status, :assigned_to, ${assignedAt}, :renewed_from, :round_no, :addon_of, :addon_next, :bill_with_parent,
                :service_list_price_snapshot, :service_customer_price_snapshot, ${COLUMNS.map((c) => `:${c}`).join(', ')})
       RETURNING case_id`,
      values,
    );

    await logEvent(tx, caseId, 'created', `เปิดเคสให้ ${values.client_name}`, actor);
    if (values.joined_midway) await logEvent(tx, caseId, 'edited', await carryLogText(tx, values), actor);
    if (values.assigned_to) {
      await logEvent(tx, caseId, 'assigned', `มอบหมายให้ ${await staffLabel(tx, values.assigned_to)}`, actor);
    }

    if (input.team) {
      /* ทีมที่ผู้ใช้เลือกมาเอง (หน้าต่อเคสติ๊กเลือก) — route ตรวจแล้วว่าทุกคนรับงานได้ · คนหลักไม่ใส่ซ้ำ
         ใส่ในทรานแซกชันเดียวกับเคส: เคสเกิดแล้วทีมต้องครบ ไม่ใช่ครึ่งๆ เพราะยิงทีละคนแล้วล้มกลางทาง */
      for (const employeeId of new Set(input.team)) {
        if (employeeId === values.assigned_to) continue;
        await tx.run(
          `INSERT INTO case_team (case_id, employee_id, added_by)
           VALUES (:case_id, :employee_id, :actor)
           ON CONFLICT DO NOTHING`,
          { case_id: caseId, employee_id: employeeId, actor: actor?.employee_id ?? null },
        );
      }
    } else if (prev) {
      // ทีมดูแลรอบก่อนตามมาด้วย (เฉพาะคนที่ยังรับงานได้) — คนหลักมาจากฟอร์มแล้ว ไม่ใส่ซ้ำ
      await tx.run(
        `INSERT INTO case_team (case_id, employee_id, added_by)
         SELECT :case_id, t.employee_id, :actor
         FROM case_team t
         JOIN employees e ON e.employee_id = t.employee_id
         WHERE t.case_id = :prev
           AND e.status IN ('active', 'probation')
           AND e.position = ANY(:front::text[])
           AND t.employee_id IS DISTINCT FROM :assigned_to
         ON CONFLICT DO NOTHING`,
        {
          case_id: caseId,
          prev: prev.case_id,
          actor: actor?.employee_id ?? null,
          front: FRONT_POSITIONS,
          assigned_to: values.assigned_to,
        },
      );
    }

    if (prev) {
      await logEvent(tx, caseId, 'renewed', `ต่อจาก ${caseCode(prev.case_id)} (รอบที่ ${values.round_no})`, actor);
      await logEvent(tx, prev.case_id, 'renewed', `ต่อเป็น ${caseCode(caseId)} (รอบที่ ${values.round_no})`, actor);
    }

    /* ต่อเคส Homecare → จองย้ายคอร์สกายภาพของรอบก่อนมารอบนี้ (ผู้ใช้เลือกวิธี A แบบจองย้าย · 10 พ.ย. 2569)
       ยังไม่ย้ายตอนนี้ — ย้ายจริงเมื่อรอบนี้เริ่ม (promoteDueAddons ใน addonLink.js) แพ็กจึงอยู่กับรอบที่ให้บริการจริงเสมอ
       เฉพาะแพ็กที่ยังเดิน + เก็บเงินใบแยก (แพ็กรวมใบมีบรรทัดเงินในใบรอบก่อน ย้ายแล้วใบรอบนี้จะดึงไปเก็บซ้ำ)
       carry_addons = รายการที่ฟอร์มติ๊กไว้ · ไม่ส่ง (เรียก API ตรง) = จองให้ทุกแพ็กที่ย้ายได้ */
    if (prev && !addonOf && !isPhysioCase(values)) {
      const eligible = await tx.all(
        `SELECT c.case_id, pp.name AS package_name
         FROM cases c LEFT JOIN physio_packages pp ON pp.physio_package_id = c.physio_package_id
         WHERE c.addon_of = :prev AND c.status NOT IN ('closed', 'cancelled') AND NOT c.bill_with_parent
         ORDER BY c.created_at, c.case_id`,
        { prev: prev.case_id },
      );
      const wanted = Array.isArray(input.carry_addons) ? new Set(input.carry_addons) : null;
      for (const pack of eligible.filter((r) => !wanted || wanted.has(r.case_id))) {
        await tx.run('UPDATE cases SET addon_next = :next WHERE case_id = :id', { id: pack.case_id, next: caseId });
        const name = pack.package_name ? `"${pack.package_name}"` : 'กายภาพ';
        await logEvent(tx, pack.case_id, 'physio_addon', `จองย้ายไปรอบที่ ${values.round_no} ของเคส Homecare — ย้ายเมื่อรอบนั้นเริ่ม`, actor);
        await logEvent(tx, caseId, 'physio_addon', `คอร์สกายภาพ ${name} ของรอบก่อน จะย้ายมาอยู่รอบนี้เมื่อรอบนี้เริ่ม`, actor);
      }
    }

    if (addonOf) {
      const pkg = await tx.one(
        'SELECT name, sessions FROM physio_packages WHERE physio_package_id = :id',
        { id: values.physio_package_id },
      );
      const label = pkg ? `${pkg.name} (${pkg.sessions} ครั้ง)` : 'แพ็คเกจกายภาพบำบัด';
      /* สองเคสขึ้นรหัส KN เดียวกัน (ตัด -R ตอนแสดง) — บอกด้วยสายบริการ/ชื่อแพ็ก ไม่ใช่รหัสอย่างเดียว */
      await logEvent(tx, caseId, 'physio_addon', `แพ็กกายภาพเสริมของเคส Homecare (${caseCode(addonOf)}) · ${label}`, actor);
      await logEvent(tx, addonOf, 'physio_addon', `เพิ่มแพ็กกายภาพ ${label} — เปิดเป็นเคสกายภาพแยก`, actor);
      if (addonNext) await logReservedMove(tx, caseId, addonNext, label, actor);
    }

    return caseId;
  }).then(findById);
}

/**
 * เคสรอบก่อนที่จะต่อ — ล็อกแถวแล้วตรวจว่าต่อได้จริง
 * ยกเลิกไปแล้ว = ไม่ได้ให้บริการจริง ไม่มีอะไรให้ต่อ · ต่อไปแล้ว (รอบใหม่ยังไม่ถูกยกเลิก) = ห้ามต่อซ้ำ
 */
async function renewalSource(tx, caseId) {
  const prev = await tx.one(
    'SELECT case_id, status, round_no, addon_of FROM cases WHERE case_id = :id FOR UPDATE',
    { id: caseId },
  );
  if (!prev) throw new ApiError(400, `ไม่พบเคสรหัส ${caseCode(caseId)} ที่จะต่อ`);
  if (prev.status === 'cancelled') {
    throw new ApiError(409, 'เคสนี้ถูกยกเลิกไปแล้ว ต่อเคสไม่ได้ — เปิดเคสใหม่แทน');
  }
  const existing = await tx.one(
    `SELECT case_id FROM cases WHERE renewed_from = :id AND status <> 'cancelled'
     ORDER BY created_at DESC LIMIT 1`,
    { id: caseId },
  );
  if (existing) {
    throw new ApiError(409, `เคส ${caseCode(caseId)} ต่อไปแล้ว (รอบที่เปิดอยู่)`, { existing_case_id: existing.case_id });
  }
  return prev;
}

const ADDON_PACKAGE_REQUIRED = 'กรุณาเลือกแพ็คเกจกายภาพบำบัด';

/**
 * เคส Homecare ที่จะเพิ่มแพ็กกายภาพเสริม — ตรวจว่าเพิ่มได้จริง
 * ต้องเป็นเคส Homecare ที่ยังให้บริการอยู่ · ใบใหม่ต้องเป็นแพ็กกายภาพ · ผู้รับบริการคนเดียวกัน
 * (ซื้อหลังเคส Homecare ปิดแล้ว = ลูกค้ากายภาพธรรมดา เปิดเคสกายภาพใหม่ได้ตามปกติ)
 * FOR SHARE: กันเคสแม่ถูกปิด/ยกเลิกระหว่างที่กำลังผูก แต่ไม่ขวางการเพิ่มแพ็กเสริมสองใบพร้อมกัน
 */
async function addonParent(tx, parentId, input) {
  const parent = await tx.one(
    `SELECT case_id, status, service_kind, physio_package_id, case_type, patient_id
     FROM cases WHERE case_id = :id FOR SHARE`,
    { id: parentId },
  );
  if (!parent) throw new ApiError(400, `ไม่พบเคสรหัส ${caseCode(parentId)} ที่จะเพิ่มแพ็กกายภาพ`);
  if (isPhysioCase(parent)) {
    throw new ApiError(400, 'เคสนี้เป็นเคสกายภาพอยู่แล้ว — แพ็กกายภาพเสริมเพิ่มได้เฉพาะเคส Homecare (ซื้อเพิ่มให้ใช้ "ต่อเคส")');
  }
  if (['closed', 'cancelled'].includes(parent.status)) {
    throw new ApiError(409, 'เคส Homecare นี้ปิดหรือยกเลิกไปแล้ว เพิ่มแพ็กกายภาพเสริมไม่ได้ — เปิดเคสกายภาพใหม่แทน');
  }
  if (!input.physio_package_id) {
    throw new ApiError(400, ADDON_PACKAGE_REQUIRED, [{ field: 'physio_package_id', message: ADDON_PACKAGE_REQUIRED }]);
  }
  if (parent.patient_id && input.patient_id !== parent.patient_id) {
    const msg = 'แพ็กกายภาพเสริมต้องเป็นของผู้รับบริการคนเดียวกับเคส Homecare';
    throw new ApiError(400, msg, [{ field: 'patient_id', message: msg }]);
  }
  return parent;
}

/**
 * ต่อรอบแพ็กกายภาพเสริม -> รอบใหม่ยังเป็นแพ็กเสริมของเคส Homecare เดิม
 * เฉพาะเมื่อเคส Homecare ยังให้บริการอยู่ รอบใหม่ยังเป็นกายภาพ และยังเป็นผู้รับบริการคนเดิม
 * ไม่ครบเงื่อนไข = เป็นเคสกายภาพธรรมดา (ไม่ error — การต่อเคสต้องไม่ล้มเพราะการผูกนี้)
 */
async function inheritedAddonParent(tx, prev, input) {
  if (!prev?.addon_of || !isPhysioService(input)) return { parent: null, next: null };
  /* ผูกกับรอบ Homecare ที่ให้บริการอยู่จริง ไม่ใช่รอบที่แพ็กรอบก่อนผูกไว้ (11 พ.ย. 2569):
     รอบเก่าปิดแล้วแต่ต่อรอบไว้ = ผูกรอบใหม่ · รอบใหม่ยังรอเริ่ม = ผูกรอบเก่าแล้วจองย้าย (เหมือนตอนต่อเคส Homecare) */
  const { parent, next } = await currentAddonRound(tx, prev.addon_of);
  if (!parent) return { parent: null, next: null };
  if (parent.patient_id && input.patient_id !== parent.patient_id) return { parent: null, next: null };
  return { parent: parent.case_id, next };
}

/** ลงประวัติการจองย้ายแพ็กไปรอบ Homecare ถัดไป — ทั้งที่แพ็กและที่รอบใหม่ (ข้อความชุดเดียวกับตอนต่อเคส Homecare) */
async function logReservedMove(tx, packId, nextId, label, actor) {
  const next = await tx.one('SELECT round_no FROM cases WHERE case_id = :id', { id: nextId });
  const round = next?.round_no ? `รอบที่ ${next.round_no}` : 'รอบถัดไป';
  await logEvent(tx, packId, 'physio_addon', `จองย้ายไป${round}ของเคส Homecare — ย้ายเมื่อรอบนั้นเริ่ม`, actor);
  await logEvent(tx, nextId, 'physio_addon', `คอร์สกายภาพ ${label} ของรอบก่อน จะย้ายมาอยู่รอบนี้เมื่อรอบนี้เริ่ม`, actor);
}

/**
 * แพ็กกายภาพเสริมของเคส Homecare นี้ (ทุกสถานะ รวมที่ยกเลิก — หน้าเคสแยกแสดงเอง)
 * สองเคสขึ้นรหัส KN เดียวกัน หน้าเว็บจึงต้องได้ชื่อแพ็ก/จำนวนครั้ง/ช่วงวัน ไว้บอกว่าเป็นใบไหน
 */
export async function physioAddons(caseId) {
  await ensureAddonLink();
  await promoteDueAddons();
  return sql.all(
    `SELECT c.case_id, c.status, c.start_date, c.end_date, c.created_at, c.bill_with_parent,
            c.addon_next, (SELECT n.round_no FROM cases n WHERE n.case_id = c.addon_next) AS addon_next_round,
            pp.name AS physio_package_name, pp.sessions * c.pkg_quantity AS physio_sessions, c.pkg_quantity,
            (SELECT COUNT(*) FROM case_visits v WHERE v.case_id = c.case_id AND v.status <> 'cancelled')::int AS booked,
            (SELECT COUNT(*) FROM case_visits v WHERE v.case_id = c.case_id AND v.check_in_at IS NOT NULL)::int AS attended
     FROM cases c
     LEFT JOIN physio_packages pp ON pp.physio_package_id = c.physio_package_id
     WHERE c.addon_of = :id
     ORDER BY c.created_at, c.case_id`,
    { id: caseId },
  );
}

/**
 * ใบแจ้งหนี้ของเคส Homecare รับบรรทัดแพ็กกายภาพเพิ่มไม่ได้แล้ว (ออกใบ/แบ่งมัดจำ/รับเงิน/แก้มือไว้)
 * -> แพ็กนี้กลับไปออกใบของตัวเองตามปกติ (route ออกใบร่างให้ต่อ) — ไม่ปล่อยให้แพ็กไม่ถูกเก็บเงินที่ไหนเลย
 */
export function billSeparately(caseId, actor) {
  return setBillWithParent(caseId, false, actor,
    'ใบแจ้งหนี้ของเคส Homecare ออกไปแล้ว/แก้ไม่ได้ — แพ็กนี้ออกใบแจ้งหนี้แยก');
}

/** ตั้ง/ปลดการรวมแพ็กกายภาพเข้าเคส Homecare (เก็บเงินในใบของ Homecare) · note = ข้อความลงประวัติ (ไม่ส่ง = ไม่ลง) */
export async function setBillWithParent(caseId, on, actor, note = null) {
  await ensureAddonLink();
  await sql.run(`UPDATE cases SET bill_with_parent = :on, updated_at = ${NOW} WHERE case_id = :id`, { id: caseId, on });
  /* กลับมาเก็บเงินใบแยก = แพ็กย้ายตามรอบ Homecare ได้แล้ว — จองรอบถัดไปที่ต่อไว้ (ถ้ามี) เหมือนแพ็กใบแยกทั่วไป
     (ตอนรวมใบ promoteDueAddons ล้างการจองให้เองอยู่แล้ว) */
  if (!on) {
    const row = await sql.one('SELECT addon_of, addon_next FROM cases WHERE case_id = :id', { id: caseId });
    if (row?.addon_of && !row.addon_next) {
      // รอบที่ต่อจากรอบที่ผูกอยู่ตรงๆ — promoteDueAddons เลื่อนต่อให้เองถ้าต่อไปหลายรอบแล้ว
      await sql.run(
        `UPDATE cases SET addon_next = (SELECT r.case_id FROM cases r
                                         WHERE r.renewed_from = :parent AND r.status <> 'cancelled'
                                         ORDER BY r.created_at DESC LIMIT 1)
         WHERE case_id = :id`,
        { id: caseId, parent: row.addon_of },
      );
    }
  }
  if (note) await logEvent(sql, caseId, 'physio_addon', note, actor);
  return findById(caseId);
}

/**
 * เคส Homecare ของผู้รับบริการคนเดียวกันที่เคสกายภาพนี้ผูกเป็นแพ็กเสริมได้ (ผู้ใช้ขอ 10 พ.ย. 2569)
 * — เคสกายภาพที่เปิดแยกไว้ก่อน (ไม่ได้เปิดจาก "+ เพิ่มแพ็กกายภาพ") ไม่มี addon_of จึงไม่ถูกรวมแถวในรายการเคส
 * ว่าง = ผูกไม่ได้ (ผูกไปแล้ว · ไม่มีผู้รับบริการ · ไม่มีเคส Homecare ที่ยังเดินอยู่)
 */
export async function addonParentCandidates(caseId) {
  await ensureAddonLink();
  return sql.all(
    `SELECT p.case_id, p.status, p.start_date, p.end_date, f.name AS format_name, g.name AS grade_name
     FROM cases c
     JOIN cases p ON p.patient_id = c.patient_id AND p.case_id <> c.case_id
     LEFT JOIN pkg_service_formats f ON f.format_id = p.pkg_format_id
     LEFT JOIN pkg_grades g          ON g.grade_id  = p.pkg_grade_id
     WHERE c.case_id = :id AND c.addon_of IS NULL AND c.patient_id IS NOT NULL
       AND p.status NOT IN ('closed', 'cancelled')
       AND NOT (COALESCE(p.service_kind, '') = 'physio' OR p.physio_package_id IS NOT NULL
                OR COALESCE(p.case_type, '') = 'physiotherapy')
     ORDER BY p.created_at DESC, p.case_id DESC`,
    { id: caseId },
  );
}

/** มุมกลับของ addonParentCandidates — จากเคส Homecare: เคสกายภาพของคนเดียวกันที่เปิดแยกไว้ ยังไม่ผูก ยังเดินอยู่ */
export async function linkableAddons(caseId) {
  await ensureAddonLink();
  return sql.all(
    `SELECT a.case_id, a.status, a.start_date, a.end_date, a.fee, a.pkg_quantity,
            pp.name AS physio_package_name, pp.sessions * a.pkg_quantity AS physio_sessions
     FROM cases h
     JOIN cases a ON a.patient_id = h.patient_id AND a.case_id <> h.case_id
     LEFT JOIN physio_packages pp ON pp.physio_package_id = a.physio_package_id
     WHERE h.case_id = :id AND h.patient_id IS NOT NULL
       AND h.status NOT IN ('closed', 'cancelled')
       AND NOT (COALESCE(h.service_kind, '') = 'physio' OR h.physio_package_id IS NOT NULL
                OR COALESCE(h.case_type, '') = 'physiotherapy')
       AND a.addon_of IS NULL AND a.status NOT IN ('closed', 'cancelled')
       AND (COALESCE(a.service_kind, '') = 'physio' OR a.physio_package_id IS NOT NULL
            OR (a.service_kind IS NULL AND a.case_type = 'physiotherapy'))
     ORDER BY a.created_at, a.case_id`,
    { id: caseId },
  );
}

/**
 * ผูกเคสกายภาพที่เปิดแยกไว้ ให้เป็นแพ็กเสริมของเคส Homecare (cases.addon_of) — ผู้ใช้ขอ 10 พ.ย. 2569
 * กติกาของแม่เหมือนตอนเปิดแพ็กเสริม (addonParent): เป็น Homecare · ยังไม่ปิด/ยกเลิก · ผู้รับบริการคนเดียวกัน
 * ตัวเอง: เป็นเคสกายภาพ · ยังไม่ผูกกับใคร · ยังไม่ปิด/ยกเลิก
 * ผูกแล้วยังเก็บเงินใบแยกเหมือนเดิม (ไม่แตะ bill_with_parent) — จะรวมใบให้กด "รวมเข้าเคส Homecare" (/bundle) ต่อ
 */
export async function linkAddon(caseId, parentId, actor) {
  await ensureAddonLink();
  await transaction(async (tx) => {
    const c = await tx.one(
      `SELECT case_id, status, addon_of, patient_id, service_kind, physio_package_id, case_type
       FROM cases WHERE case_id = :id FOR UPDATE`,
      { id: caseId },
    );
    if (!c) throw new ApiError(404, `ไม่พบเคสรหัส ${caseCode(caseId)}`);
    if (c.addon_of === parentId) return; // ผูกไว้แล้ว — กดซ้ำไม่ error
    if (c.addon_of) throw new ApiError(409, `เคสนี้เป็นแพ็กเสริมของเคส Homecare ${caseCode(c.addon_of)} อยู่แล้ว`);
    if (!isPhysioCase(c)) throw new ApiError(400, 'ผูกเป็นแพ็กเสริมได้เฉพาะเคสกายภาพ');
    if (['closed', 'cancelled'].includes(c.status)) throw new ApiError(409, 'เคสกายภาพนี้ปิดหรือยกเลิกไปแล้ว — ผูกไม่ได้');
    if (!c.patient_id) throw new ApiError(400, 'เคสนี้ยังไม่ได้ผูกแฟ้มผู้รับบริการ — ผูกแฟ้มก่อนจึงจะตรวจได้ว่าเป็นคนเดียวกัน');
    if (parentId === caseId) throw new ApiError(400, 'ผูกเคสกับตัวเองไม่ได้');

    // physio_package_id: เคสกายภาพแบบเก่าที่ไม่มีแพ็กยังผูกได้ — ส่ง true กันกติกา "ต้องเลือกแพ็ก" ของการเปิดใหม่
    const parent = await addonParent(tx, parentId, { physio_package_id: c.physio_package_id ?? true, patient_id: c.patient_id });
    // addonParent ข้ามการเทียบตัวตนเมื่อแม่ไม่มีแฟ้ม (เปิดแพ็กใหม่ยอมได้) — ผูกเคสที่มีอยู่แล้วต้องเป็นคนเดียวกันแน่ๆ (ตรวจ 10 พ.ย. 2569)
    if (parent.patient_id !== c.patient_id) {
      throw new ApiError(400, 'เคส Homecare นี้ไม่ได้ผูกแฟ้มผู้รับบริการคนเดียวกัน — ผูกแฟ้มให้ตรงกันก่อน');
    }
    /* เคส Homecare ต่อรอบไว้แล้ว = จองย้ายแพ็กตามไปด้วย (11 พ.ย. 2569 — เดิมล้างเป็น NULL แพ็กจึงค้างรอบเก่า)
       รอบใหม่เริ่มไปแล้วก็จองได้ — promoteDueAddons ย้ายให้ตอนเปิดดูครั้งถัดไป */
    const { next } = await currentAddonRound(tx, parent.case_id);
    await tx.run(
      `UPDATE cases SET addon_of = :parent, addon_next = :next, updated_at = ${NOW} WHERE case_id = :id`,
      { id: caseId, parent: parent.case_id, next },
    );

    const pkg = c.physio_package_id
      ? await tx.one('SELECT name, sessions FROM physio_packages WHERE physio_package_id = :id', { id: c.physio_package_id })
      : null;
    const label = pkg ? `${pkg.name} (${pkg.sessions} ครั้ง)` : 'เคสกายภาพ';
    await logEvent(tx, caseId, 'physio_addon', `ผูกเป็นแพ็กกายภาพเสริมของเคส Homecare (${caseCode(parent.case_id)}) · ${label} · ใบแจ้งหนี้แยกเหมือนเดิม`, actor);
    await logEvent(tx, parent.case_id, 'physio_addon', `ผูกเคสกายภาพที่เปิดแยกไว้ (${caseCode(caseId)}) เป็นแพ็กเสริม · ${label}`, actor);
    if (next) await logReservedMove(tx, caseId, next, label, actor);
  });
  return findById(caseId);
}

/**
 * ยกเลิกการผูกแพ็กกายภาพเสริม (ผูกผิดเคส/ผิดคน) — กลับเป็นเคสกายภาพแยก (ตรวจ 10 พ.ย. 2569)
 * ทำได้เฉพาะแพ็กที่เก็บเงินใบแยก: แพ็กที่รวมใบแล้วมีบรรทัดอยู่ในใบแจ้งหนี้ของ Homecare
 * ถอดออกเฉยๆ จะทิ้งยอดค้างในใบนั้นและแพ็กจะไม่มีใบของตัวเอง — ต้องจัดการใบก่อน จึงไม่ให้ทำจากปุ่มนี้
 * ใบแจ้งหนี้/นัด/ค่าจ้างของแพ็กอยู่ที่เคสกายภาพอยู่แล้ว ไม่ต้องย้ายอะไร แค่ล้าง addon_of
 */
export async function unlinkAddon(caseId, actor) {
  await ensureAddonLink();
  await transaction(async (tx) => {
    const c = await tx.one(
      'SELECT case_id, addon_of, bill_with_parent FROM cases WHERE case_id = :id FOR UPDATE',
      { id: caseId },
    );
    if (!c) throw new ApiError(404, `ไม่พบเคสรหัส ${caseCode(caseId)}`);
    if (!c.addon_of) return; // ไม่ได้ผูกอยู่แล้ว — กดซ้ำไม่ error
    if (c.bill_with_parent) {
      throw new ApiError(409, 'แพ็กนี้เก็บเงินรวมอยู่ในใบแจ้งหนี้ของเคส Homecare — ยกเลิกการผูกไม่ได้ (บรรทัดแพ็กในใบนั้นจะค้าง) ติดต่อการเงินเพื่อแยกใบก่อน');
    }
    await tx.run(`UPDATE cases SET addon_of = NULL, addon_next = NULL, updated_at = ${NOW} WHERE case_id = :id`, { id: caseId });
    await logEvent(tx, caseId, 'physio_addon', `ยกเลิกการผูกกับเคส Homecare (${caseCode(c.addon_of)}) — กลับเป็นเคสกายภาพแยก`, actor);
    await logEvent(tx, c.addon_of, 'physio_addon', `ยกเลิกการผูกแพ็กกายภาพ (${caseCode(caseId)}) — แพ็กกลับเป็นเคสแยก`, actor);
  });
  return findById(caseId);
}

/** ชื่อช่องที่เอาไปเขียนลงประวัติ — ช่องที่ไม่มีในนี้ใช้ชื่อคอลัมน์ไปตรงๆ (ดีกว่าไม่บอกเลย) */
const FIELD_LABELS = {
  title: 'ชื่อเคส', case_type: 'ประเภทเคส', customer_id: 'ผู้ว่าจ้าง', patient_id: 'ผู้รับการดูแล',
  service_kind: 'สายบริการ', pkg_grade_id: 'เกรด', pkg_format_id: 'รูปแบบบริการ',
  pkg_staff_tier: 'ระดับพนักงาน', pkg_english: 'ค่าภาษาอังกฤษ', physio_package_id: 'แพ็คเกจกายภาพบำบัด',
  pkg_quantity: 'จำนวนแพ็ก',
  joined_midway: 'เข้าระบบกลางทาง', carried_used: 'ใช้ไปแล้วก่อนเข้าระบบ',
  carried_paid: 'ชำระแล้วก่อนเข้าระบบ', carried_staff_paid: 'ค่าจ้างที่จ่ายนอกระบบ',
  client_name: 'ชื่อผู้รับบริการ', patient_gender: 'เพศ', patient_age: 'อายุ',
  weight_kg: 'น้ำหนัก', height_cm: 'ส่วนสูง', medical_history: 'โรคประจำตัว',
  current_symptoms: 'อาการปัจจุบัน', medical_devices: 'อุปกรณ์การแพทย์', care_goal: 'เป้าหมายการดูแล',
  service_start_preference: 'ความสะดวกเริ่มบริการ', address: 'ที่อยู่', client_phone: 'เบอร์ติดต่อ',
  nurse_call_preference: 'ความต้องการผู้ดูแล', start_date: 'วันเริ่ม', end_date: 'วันสิ้นสุด',
  fee: 'ค่าบริการ', staff_pay: 'ค่าจ้างพนักงาน', addons: 'อุปกรณ์เสริม/หัตถการ',
  geo_lat: 'พิกัด', geo_lng: 'พิกัด', geofence_radius_m: 'รัศมีเช็คอิน', note: 'หมายเหตุ',
};

/**
 * ช่องที่ค่าเปลี่ยนจริงเทียบกับของเดิม — PATCH จากหน้าเว็บส่งมาทั้งฟอร์ม
 * ถ้าไม่กรอง ประวัติจะบอกว่า "แก้ทุกช่อง" ทุกครั้งที่กดบันทึก จนอ่านไม่ได้ความ
 * เทียบเป็นข้อความเพราะ Postgres คืนตัวเลข/วันที่มาคนละชนิดกับที่หน้าเว็บส่งมา
 */
function changedLabels(current, values, fields) {
  const labels = [];
  for (const f of fields) {
    if (f === 'addons') {
      // values.addons เป็น JSON ที่ stringify แล้ว ส่วนของเดิมเป็น array — เทียบในรูปเดียวกัน
      if (JSON.stringify(normalizeAddons(current?.addons)) === values.addons) continue;
    } else if (String(current?.[f] ?? '') === String(values[f] ?? '')) continue;
    const label = FIELD_LABELS[f] ?? f;
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

/* ตัวเลือกบริการที่ระบุตัวแพ็คเกจ/เรทจริง — ไม่รวม service_kind เพราะเคสเก่าที่ยังว่าง
   ถูกเติมให้ตอนเปิดฟอร์มแก้ ทั้งที่แพ็คเกจไม่ได้เปลี่ยน (นับรวมแล้วจะเหมือนเปลี่ยนบริการทุกครั้ง) */
const SERVICE_ID_FIELDS = ['physio_package_id', 'pkg_format_id', 'pkg_grade_id', 'pkg_staff_tier'];

/* ช่องที่ล็อกเมื่อเคสจบแล้ว — เทียบค่าจริง ไม่ใช่แค่ "ส่งมา" เพราะฟอร์มเต็มส่งทุกช่องกลับมาเสมอ */
const LOCKED_WHEN_DONE = [
  ['fee', 'ค่าบริการ', (v) => (v == null ? null : Number(v))],
  ['staff_pay', 'ค่าจ้างพนักงาน', (v) => (v == null ? null : Number(v))],
  ['pkg_quantity', 'จำนวนแพ็ก', (v) => packQty({ pkg_quantity: v })],
  ['carried_used', 'ยอดใช้ไปก่อนเข้าระบบ', (v) => Number(v ?? 0)],
  ['carried_paid', 'ยอดชำระก่อนเข้าระบบ', (v) => Number(v ?? 0)],
  ['carried_staff_paid', 'ค่าจ้างที่จ่ายนอกระบบ', (v) => Number(v ?? 0)],
  ['start_date', 'วันเริ่ม', (v) => v || null],
  ['end_date', 'วันสิ้นสุด', (v) => v || null],
  ['customer_id', 'ผู้ว่าจ้าง', (v) => v || null],
  ['addons', 'อุปกรณ์เสริม/หัตถการ', (v) =>
    JSON.stringify(normalizeAddons(typeof v === 'string' ? JSON.parse(v) : v))],
];

function lockedFieldChanges(current, values) {
  return LOCKED_WHEN_DONE
    .filter(([col, , norm]) => col in values && norm(current[col]) !== norm(values[col]))
    .map(([, label]) => label);
}

const serviceChanged = (current, values) =>
  SERVICE_ID_FIELDS.some((f) => f in values && String(current?.[f] ?? '') !== String(values[f] ?? ''));
const qtyChanged = (current, values) => 'pkg_quantity' in values && packQty(current) !== packQty(values);

/** ชื่อบริการที่อ่านรู้เรื่อง ไว้เขียนลงประวัติ — ตารางแพ็คเกจถูกแก้/ลบทีหลังได้ จึงเก็บเป็นข้อความ ณ ตอนนั้น */
async function serviceLabel(tx, s) {
  if (s.physio_package_id) {
    const p = await tx.one(
      'SELECT name, sessions FROM physio_packages WHERE physio_package_id = :id',
      { id: s.physio_package_id },
    );
    return p ? `${p.name} (${p.sessions} ครั้ง)` : `แพ็คเกจกายภาพ #${s.physio_package_id}`;
  }
  if (s.pkg_format_id) {
    const f = await tx.one('SELECT name FROM pkg_service_formats WHERE format_id = :id', { id: s.pkg_format_id });
    const g = s.pkg_grade_id
      ? await tx.one('SELECT name FROM pkg_grades WHERE grade_id = :id', { id: s.pkg_grade_id })
      : null;
    return [f?.name ?? `รูปแบบ #${s.pkg_format_id}`, g?.name, s.pkg_staff_tier].filter(Boolean).join(' · ');
  }
  return 'ไม่ระบุบริการ';
}

const bahtText = (n) => (n == null ? 'ไม่ระบุ' : `${Number(n).toLocaleString('th-TH')} บาท`);

/**
 * ค่าเดิม → ค่าใหม่ ของบริการและค่าบริการ — สองอย่างที่ต้องไล่ย้อนได้ว่าเคยขายอะไรในราคาเท่าไร
 * ค่าจ้างพนักงานไม่ใส่ตัวเลข: ประวัติเคสเปิดให้ HR อ่านด้วย ซึ่งไม่ควรเห็นตัวเลขฝั่งต้นทุน
 */
async function valueChanges(tx, current, values) {
  const out = [];
  if (serviceChanged(current, values)) {
    const before = await serviceLabel(tx, current);
    const after = await serviceLabel(tx, { ...current, ...values });
    if (before !== after) out.push(`บริการ: ${before} → ${after}`);
  }
  if (qtyChanged(current, values)) {
    out.push(`จำนวนแพ็ก: ${packQty(current)} → ${packQty(values)}`);
  }
  if ('joined_midway' in values && Boolean(current?.joined_midway) !== Boolean(values.joined_midway)) {
    out.push(values.joined_midway ? 'ตั้งเป็นเคสที่เข้าระบบกลางทาง' : 'ยกเลิกการเป็นเคสกลางทาง (ล้างยอดยกมา)');
  }
  if ('carried_used' in values && Number(current?.carried_used ?? 0) !== Number(values.carried_used)) {
    out.push(`ใช้ไปแล้วก่อนเข้าระบบ: ${Number(current?.carried_used ?? 0)} → ${values.carried_used}`);
  }
  if ('carried_paid' in values && Number(current?.carried_paid ?? 0) !== Number(values.carried_paid)) {
    out.push(`ชำระแล้วก่อนเข้าระบบ: ${bahtText(current?.carried_paid ?? 0)} → ${bahtText(values.carried_paid)}`);
  }
  if ('fee' in values && String(current?.fee ?? '') !== String(values.fee ?? '')) {
    out.push(`ค่าบริการ: ${bahtText(current?.fee)} → ${bahtText(values.fee)}`);
  }
  if ('addons' in values) {
    const before = addonsTotal(current?.addons);
    const after = addonsTotal(JSON.parse(values.addons));
    if (before !== after) out.push(`อุปกรณ์เสริม/หัตถการ: ${bahtText(before)} → ${bahtText(after)}`);
  }
  return out;
}

/**
 * เคสที่เปิดตอนรู้แค่ผู้ว่าจ้าง (ชื่อผู้รับบริการเป็น PATIENT_PENDING ไม่มีแฟ้มผู้รับบริการ) แล้วเพิ่งกรอกชื่อจริงในหน้าแก้
 * → สร้างแฟ้มผู้รับบริการจากข้อมูลในเคส ผูกกับผู้ว่าจ้างเดียวกัน คืนรหัส PAT ใหม่ (ไม่เข้าเงื่อนไข = null)
 *
 * จำกัดเฉพาะเคสที่เคยเป็น "ยังไม่ระบุผู้รับบริการ" — เคสเก่าที่มีชื่อจริงแต่ไม่มีแฟ้ม (ก่อนมีระบบแฟ้มผู้รับบริการ)
 * ไม่ถูกสร้างแฟ้มเงียบๆ ทุกครั้งที่มีคนกดบันทึก
 */
async function patientForNamedCase(tx, current, values, patientCode) {
  if (current.patient_id || current.client_name !== PATIENT_PENDING) return null;
  if ('patient_id' in values && values.patient_id) return null; // ผู้เรียกผูกแฟ้มเดิมมาให้เองแล้ว
  const name = values.client_name;
  if (!name || name === PATIENT_PENDING) return null;

  // รหัสผู้รับบริการเป็นเลขที่เจ้าหน้าที่กรอก (KN…) ระบบออกเองไม่ได้ — ได้ชื่อแล้วต้องได้รหัสมาคู่กัน
  if (!patientCode) {
    throw new ApiError(400, 'กรุณากรอกรหัสผู้รับบริการ (KN) เพื่อสร้างแฟ้มผู้รับบริการให้เคสนี้', [
      { field: 'patient_code', message: 'กรอกรหัสผู้รับบริการ เช่น KN690202463' },
    ]);
  }
  await ensurePatientCodeFree(tx, patientCode);

  const pick = (col) => (col in values ? values[col] : current[col]) ?? null;
  const patientId = patientCode;
  await tx.run(
    `INSERT INTO patients (patient_id, name, gender, age, weight_kg, height_cm, medical_history, address, customer_id, status)
     VALUES (:patient_id, :name, :gender, :age, :weight_kg, :height_cm, :medical_history, :address, :customer_id, 'active')`,
    {
      patient_id: patientId,
      name,
      gender: pick('patient_gender'),
      age: pick('patient_age'),
      weight_kg: pick('weight_kg'),
      height_cm: pick('height_cm'),
      medical_history: pick('medical_history'),
      address: pick('address'),
      customer_id: pick('customer_id'),
    },
  );
  return patientId;
}

export async function update(caseId, rawInput, actor) {
  await ensureCasePriceSnapshots();
  await ensureAddonLink();
  await ensureFormatDays(); // ตรวจยอดยกมากับจำนวนวันของรูปแบบ Homecare (ALTER นอกทรานแซกชัน)
  // สลับสายบริการตอนแก้เคส ต้องล้างของสายเดิมด้วย ไม่งั้นค้างเป็นเคสที่มีทั้งเรท Homecare และแพ็คเกจกายภาพบำบัด
  const input = clearUnusedKind(rawInput);
  const fields = COLUMNS.filter((col) => col in input);
  if (fields.length === 0) return findById(caseId);
  let nextId = null;

  const values = { case_id: caseId };
  for (const col of fields) values[col] = input[col] ?? null;
  // ล้างชื่อผู้รับบริการในหน้าแก้ = กลับไปเป็น "ยังไม่ระบุ" (คอลัมน์ NOT NULL)
  if ('client_name' in values && !values.client_name) values.client_name = PATIENT_PENDING;
  if ('pkg_quantity' in values) values.pkg_quantity = packQty(values); // NOT NULL — ส่งค่าว่างมา = 1

  await transaction(async (tx) => {
    const payState = await staffPayUpdateForTransaction(tx, caseId, input);
    const { current, mode: payMode } = payState;

    /* ยอดยกมา: ส่งช่องไหนมาก็เขียนชุดเต็มตามสถานะ "กลางทาง" สุดท้าย (เอาติ๊กออก = ล้างเป็น 0) — ต้องรู้ของเดิมจึงทำหลังล็อก */
    if (['joined_midway', ...CARRY_FIELDS].some((f) => f in values)) {
      const joined = 'joined_midway' in values ? Boolean(values.joined_midway) : Boolean(current.joined_midway);
      const merged = { ...current, ...input };
      normalizeCarry(values, merged, joined);
      for (const f of ['joined_midway', ...CARRY_FIELDS]) if (!fields.includes(f)) fields.push(f);
    }

    // หัตถการเดิมคงเลข VN เดิม หัตถการที่เพิ่งเพิ่มได้เลขใหม่ (ต้องรู้ของเดิมก่อน จึงทำหลังล็อกเคส)
    if ('addons' in values) values.addons = JSON.stringify(await withProcedureNumbers(tx, values.addons, current.addons));

    /* เคสที่จบแล้วเปลี่ยนแพ็คเกจย้อนหลังไม่ได้ — ค่าบริการ/ชื่อเคส/ใบแจ้งหนี้จะเปลี่ยนตาม
       ทั้งที่งานเกิดขึ้นไปแล้วตามแพ็คเกจเดิม ต้องเปิดเคสใหม่ก่อน (กติกาเดียวกับการจับคู่/เริ่มงาน) */
    if (['closed', 'cancelled'].includes(current.status) && serviceChanged(current, values)) {
      throw new ApiError(409, 'เคสนี้ปิดหรือยกเลิกไปแล้ว จึงเปลี่ยนแพ็คเกจไม่ได้ — ต้องเปิดเคสใหม่ก่อน');
    }

    /* ฝั่งเคส Homecare "แม่" ที่มีแพ็กกายภาพเสริมผูกอยู่ (ตรวจ 10 พ.ย. 2569 — เดิมไม่มีด่านฝั่งนี้):
       สลับเป็นสายกายภาพ = กลายเป็นเคสกายภาพที่มีแพ็กกายภาพซ้อน · เปลี่ยนผู้รับบริการ = แพ็กไปผูกกับเคสของอีกคน
       ทั้งสองอย่างทำให้แพ็ก (และบรรทัดในใบแจ้งหนี้ถ้ารวมใบ) ผิดเจ้าของ — ต้องยกเลิกการผูก/ยกเลิกแพ็กก่อน */
    if (!current.addon_of) {
      const linked = await tx.all(
        "SELECT case_id FROM cases WHERE addon_of = :id AND status <> 'cancelled'",
        { id: caseId },
      );
      if (linked.length) {
        const next = { ...current, ...values };
        if (serviceChanged(current, values) && isPhysioCase(next)) {
          throw new ApiError(409, `เคสนี้มีแพ็กกายภาพเสริมผูกอยู่ ${linked.length} แพ็ก จึงเปลี่ยนเป็นสายกายภาพไม่ได้ — ยกเลิกการผูกหรือยกเลิกแพ็กก่อน`);
        }
        // '' กับ null = ไม่มีแฟ้มเหมือนกัน (ฟอร์มส่งค่าว่างมาได้) — ไม่นับเป็นการเปลี่ยน
        if ('patient_id' in values && (values.patient_id || null) !== (current.patient_id || null)) {
          const msg = `เคสนี้มีแพ็กกายภาพเสริมผูกอยู่ ${linked.length} แพ็ก จึงเปลี่ยนผู้รับบริการไม่ได้ — ยกเลิกการผูกก่อน (แพ็กต้องเป็นของคนเดียวกัน)`;
          throw new ApiError(409, msg, [{ field: 'patient_id', message: msg }]);
        }
      }
    }

    /* แพ็กกายภาพเสริมของเคส Homecare — เปลี่ยนแพ็กกายภาพได้ แต่สลับเป็น Homecare/ไม่ระบุไม่ได้
       (กลายเป็นเคส Homecare ซ้อนในเคส Homecare) และย้ายไปเป็นของผู้รับบริการคนอื่นไม่ได้ */
    if (current.addon_of) {
      const next = { ...current, ...values };
      if (serviceChanged(current, values) && !isPhysioService(next)) {
        throw new ApiError(409, 'เคสนี้เป็นแพ็กกายภาพเสริมของเคส Homecare จึงเปลี่ยนเป็นบริการสายอื่นไม่ได้ — ยกเลิกเคสนี้แล้วแก้ที่เคส Homecare แทน');
      }
      if (serviceChanged(current, values) && !next.physio_package_id) {
        throw new ApiError(400, ADDON_PACKAGE_REQUIRED, [{ field: 'physio_package_id', message: ADDON_PACKAGE_REQUIRED }]);
      }
      /* แพ็กที่เก็บเงินรวมในใบ Homecare ไม่มีใบของตัวเอง — อุปกรณ์/หัตถการที่ใส่ตรงนี้จะไม่ถูกเก็บเงินที่ไหนเลย */
      if (current.bill_with_parent && 'addons' in values && normalizeAddons(JSON.parse(values.addons ?? '[]')).length > 0) {
        const msg = 'แพ็กนี้เก็บเงินรวมในใบของเคส Homecare — เพิ่มอุปกรณ์/หัตถการที่เคส Homecare แทน';
        throw new ApiError(400, msg, [{ field: 'addons', message: msg }]);
      }
      if ('patient_id' in values && values.patient_id !== current.patient_id) {
        const parent = await tx.one('SELECT patient_id FROM cases WHERE case_id = :id', { id: current.addon_of });
        if (parent?.patient_id && values.patient_id !== parent.patient_id) {
          const msg = 'แพ็กกายภาพเสริมต้องเป็นของผู้รับบริการคนเดียวกับเคส Homecare';
          throw new ApiError(400, msg, [{ field: 'patient_id', message: msg }]);
        }
      }
    }

    // manager ส่ง null หรือมีการเปลี่ยนตัวเลือกบริการจริงโดยไม่ได้ส่งค่าจ้าง = ใช้ค่าจากบริการใหม่
    // note-only PATCH / ฟอร์มเต็มของ HR ที่ตัวเลือกเดิมไม่เปลี่ยน = preserve ค่าพิเศษเดิม
    if (payMode !== 'preserve') {
      if (!fields.includes('staff_pay')) fields.push('staff_pay');
      values.staff_pay = payState.staff_pay;
    }

    const nextStart = 'start_date' in values ? values.start_date : current.start_date;
    const nextEnd = 'end_date' in values ? values.end_date : current.end_date;
    if (('start_date' in values || 'end_date' in values) && nextStart && nextEnd && nextEnd < nextStart) {
      throw new ApiError(400, END_BEFORE_START, [{ field: 'end_date', message: END_BEFORE_START }]);
    }

    /* เคสที่ปิด/ยกเลิกแล้ว: ตัวเลขเงินกับช่วงสัญญาถูกใช้ไปแล้ว (ใบแจ้งหนี้ · ค่าจ้าง · รอบต่อเคส)
       แก้ย้อนหลังได้แปลว่าตัวเลขเปลี่ยนหลังส่งไปทำเงินเดือน/ออกใบแล้วโดยไม่มีใครรู้ — ต้องเปิดเคสใหม่ก่อน
       ช่องอื่น (ข้อมูลผู้รับบริการ ที่อยู่ หมายเหตุ) ยังแก้ได้ เป็นข้อมูลอ้างอิง ไม่ไหลเข้าเงิน */
    if (['closed', 'cancelled'].includes(current.status)) {
      const locked = lockedFieldChanges(current, values);
      if (locked.length > 0) {
        throw new ApiError(
          409,
          `เคสนี้ปิดหรือยกเลิกไปแล้ว จึงแก้${locked.join(' / ')}ไม่ได้ — ต้องเปิดเคสใหม่ก่อน`,
        );
      }
    }

    if (serviceChanged(current, values) || qtyChanged(current, values) || 'fee' in values) {
      const priceSnapshot = await servicePriceSnapshot(tx, { ...current, ...values });
      values.service_list_price_snapshot = priceSnapshot.list;
      values.service_customer_price_snapshot = priceSnapshot.customer;
      fields.push('service_list_price_snapshot', 'service_customer_price_snapshot');
    }
    // เปลี่ยนแพ็ก/ราคา/ค่าจ้าง/ยอดยกมา แล้วยอดยกมาต้องยังไม่เกินของที่ซื้อ (เคสที่ไม่ได้เป็นกลางทาง assertCarry ข้ามเอง)
    await assertCarry(tx, { ...current, ...values });

    // เคสที่เปิดโดยรู้แค่ผู้ว่าจ้าง เพิ่งได้ชื่อผู้รับบริการ → สร้างแฟ้มผู้รับบริการแล้วผูกกับเคส (ทรานแซกชันเดียวกัน)
    const newPatient = await patientForNamedCase(tx, current, values, input.patient_code);
    if (newPatient) {
      values.patient_id = newPatient;
      if (!fields.includes('patient_id')) fields.push('patient_id');
    }

    const changed = changedLabels(current, values, fields);
    const details = await valueChanges(tx, current, values);

    /* สลับสายบริการ (Homecare ↔ กายภาพ) = ประเภทเคสต้องตาม ไม่งั้นพนักงานได้แบบบันทึกผิดชุด
       ทำหลังนับ "ช่องที่แก้" แล้ว — ช่องนี้ไม่มีในหน้าเว็บ ไม่ต้องขึ้นในประวัติว่าแก้ประเภทเคส */
    if (!('case_type' in input) && isPhysioCase({ ...current, ...values }) !== isPhysioCase(current)) {
      values.case_type = caseTypeForService({ ...current, ...values });
      if (!fields.includes('case_type')) fields.push('case_type');
    }
    if (newPatient) details.push(`สร้างแฟ้มผู้รับบริการ ${newPatient}`);

    /* รหัสเคสตามผู้รับบริการ — เพิ่งผูกแฟ้ม/เปลี่ยนคน/เคสเก่าที่ยังเป็น VN หรือ CASE-xxxx = เปลี่ยนรหัสให้
       ทุกตารางที่อ้างเคสเป็น ON UPDATE CASCADE กะ ใบแจ้งหนี้ ค่าจ้าง รายงาน ทีม ประวัติ และสายต่อเคส
       จึงตามรหัสใหม่ไปเองในคำสั่งเดียวกัน · ถอดแฟ้มออก (patient_id ว่าง) = คงรหัสเดิม */
    const patientId = 'patient_id' in values ? values.patient_id : current.patient_id;
    if (patientId && !isCaseOfPatient(caseId, patientId)) {
      nextId = await caseIdForPatient(tx, patientId, caseId);
      details.push(`เปลี่ยนรหัสเคส ${caseCode(caseId)} → ${caseCode(nextId)}`);
    }
    values.next_case_id = nextId ?? caseId;
    const sets = [...fields.map((c) => `${c} = :${c}`), 'case_id = :next_case_id', `updated_at = ${NOW}`];
    await tx.run(
      `UPDATE cases
       SET ${sets.join(', ')}
       WHERE case_id = :case_id`,
      values,
    );
    // คิวแจ้งเตือนไม่มี FK cascade — ย้ายตามรหัสใหม่เอง (ดู lib/caseRefs.js)
    if (nextId) {
      await renameCaseRefs(tx, () => ':to_id', (col) => `${col} = :from_id`, { from_id: caseId, to_id: nextId });
    }

    // ไม่มีอะไรเปลี่ยน = ไม่บันทึก (กดบันทึกโดยไม่แก้อะไรไม่ควรมีบรรทัดขึ้นในประวัติ)
    if (changed.length > 0 || nextId) {
      const shown = (changed.length ? changed : ['รหัสเคส']).slice(0, 8).join(', ');
      const more = changed.length > 8 ? ` และอีก ${changed.length - 8} ช่อง` : '';
      const extra = details.length > 0 ? ` — ${details.join(' · ')}` : '';
      // เปลี่ยนรหัสแล้วแถวของรหัสเดิมไม่มีอยู่ — ประวัติต้องผูกกับรหัสใหม่ (ไม่งั้นชน FK)
      await logEvent(tx, nextId ?? caseId, 'edited', `แก้ ${shown}${more}${extra}`, actor);
    }
  });

  return findById(nextId ?? caseId);
}

/**
 * จับคู่พนักงาน — เคสที่ปิด/ยกเลิกแล้วต้องเปิดใหม่ก่อนถึงจะจับคู่ได้ (เช็คที่ชั้น route)
 * ถ้าเคสกำลังให้บริการอยู่แล้ว (in_progress) การเปลี่ยนพนักงานไม่ควรดึงสถานะถอยกลับไป 'assigned'
 */
// Every lifecycle operation locks the same case before checking its state or
// touching visits/team members. Route prechecks can be stale by this point.
const ACTIVE_CASE_STATES = ['unassigned', 'assigned', 'in_progress'];
async function caseForTransition(tx, caseId, allowed) {
  const row = await tx.one('SELECT status, assigned_to FROM cases WHERE case_id = :id FOR UPDATE', { id: caseId });
  if (!row) throw new ApiError(404, 'ไม่พบเคสนี้');
  if (!allowed.includes(row.status)) {
    throw new ApiError(409, 'สถานะเคสเปลี่ยนแล้ว หรือไม่รองรับการทำรายการนี้ กรุณาโหลดข้อมูลใหม่');
  }
  return row;
}

/**
 * ย้ายกะที่ "ยังไม่ถึงวันและยังไม่มีใครไป" ของคนหนึ่ง (from = null คือกะที่ยังไม่มีคน) ไปให้อีกคน (to = null คือปล่อยว่าง)
 *
 * ต้องย้ายตามทุกครั้งที่เปลี่ยนคนดูแลเคส — ไม่งั้นกะในตารางยังเป็นชื่อคนเดิม:
 * คนเดิมยังเห็นงานวันนี้ของเคสที่ตัวเองถูกถอดไปแล้ว ส่วนคนใหม่เปิดหน้า "งานวันนี้" แล้วไม่เจออะไรเลย
 * และกะที่ลงไว้ตอนเคสยังไม่มีคน (assigned_to = NULL) จะไม่มีวันมีเจ้าของ เช็คอินไม่ได้ตลอดไป
 *
 * ไม่แตะกะที่เช็คอินแล้ว (เป็นบันทึกว่าใครไปจริง) กะของวันที่ผ่านมาแล้ว (เป็นประวัติขาดงานของคนเดิม)
 * และกะที่ยกเลิก — ต้องเรียกหลังล็อกแถวเคสแล้ว (caseForTransition) ลำดับล็อกจึงเหมือนเช็คอิน/ปิดเคส
 */
async function moveFutureVisits(tx, caseId, { from, to, includeUnassigned = false }) {
  if (!from && !includeUnassigned) return [];
  /* ล้างธง "เตือนพนักงานแล้ว" ของกะที่ย้ายคน (ตรวจ 11 พ.ย. 2569) — กติกาเดียวกับ updateVisit
     เดิมไม่ล้าง: คนเดิมได้เตือนวันก่อนนัดไปแล้ว → ย้ายกะให้คนใหม่ → คนใหม่ไม่ได้เตือนเลยเพราะธงบอกว่าเตือนแล้ว
     ธงเตือนญาติไม่แตะ — วันเวลานัดไม่ได้เปลี่ยน ญาติรู้นัดอยู่แล้ว
     ผู้เรียกต้อง ensureVisitReminderColumns() ก่อนเปิด transaction (คอลัมน์สร้างแบบ lazy)
     คืนแถวที่ย้าย — removeTeamMember ใช้แจ้งคนหลักที่รับกะต่อ */
  return tx.all(
    `UPDATE case_visits
     SET assigned_to = :to, remind_day_at = NULL, remind_3h_at = NULL, updated_at = ${NOW}
     WHERE case_id = :case_id AND status <> 'cancelled' AND check_in_at IS NULL
       AND visit_date >= :today
       AND (assigned_to = :from ${includeUnassigned ? 'OR assigned_to IS NULL' : ''})
       AND assigned_to IS DISTINCT FROM :to
       -- กะที่ส่งให้พาร์ทเนอร์ (partners/) เป็นงานของบริษัทนั้น — เปลี่ยนคนดูแลเคสแล้วต้องไม่ถูกย้ายตามไปด้วย
       AND partner_id IS NULL
     RETURNING visit_id, visit_date, planned_start, planned_end, assigned_to, status`,
    { case_id: caseId, from: from ?? null, to: to ?? null, today: isoDateTH(new Date()) },
  );
}

const movedNote = (rows, who) => {
  const n = rows?.length ?? 0;
  return n > 0 ? ` · ย้ายกะที่ยังไม่ถึงวัน ${n} กะ${who ? `ให้ ${who}` : ' (ยังไม่มีคนรับ)'}` : '';
};

export async function assign(caseId, employeeId, actor) {
  await ensureVisitReminderColumns(); // moveFutureVisits ล้างธงเตือน — คอลัมน์ต้องมีก่อนเปิด transaction
  await transaction(async (tx) => {
    const previous = await caseForTransition(tx, caseId, ACTIVE_CASE_STATES);

    await tx.run(
      `UPDATE cases
       SET assigned_to = :employee_id,
           status = CASE WHEN status = 'in_progress' THEN 'in_progress' ELSE 'assigned' END,
           assigned_at = ${NOW}, updated_at = ${NOW}
       WHERE case_id = :case_id`,
      { case_id: caseId, employee_id: employeeId },
    );

    /* คนที่ถูกตั้งเป็นผู้รับผิดชอบหลัก ต้องไม่ค้างอยู่ในทีมด้วย — ไม่งั้นชื่อเดียวโผล่สองที่บนหน้าจอ
       และตอนถอดคนหลักออก ระบบจะ "เลื่อนคนเดิมขึ้นมาแทนตัวเอง" วนอยู่แบบนั้น */
    await tx.run('DELETE FROM case_team WHERE case_id = :case_id AND employee_id = :employee_id', {
      case_id: caseId,
      employee_id: employeeId,
    });

    /* กะข้างหน้าของคนหลักคนเดิม + กะที่ลงไว้ตอนยังไม่มีคน ตามไปเป็นของคนใหม่ (ดู moveFutureVisits)
       กะที่ฝากคนอื่นในทีมไว้ไม่แตะ — นั่นคือการจัดคนรายกะที่ตั้งใจไว้แล้ว */
    const moved = await moveFutureVisits(tx, caseId, {
      from: previous?.assigned_to,
      to: employeeId,
      includeUnassigned: true,
    });

    // สลับคนกลางคันคือจังหวะที่ต้องไล่ย้อนได้มากที่สุด — บันทึกทั้งคนเก่าและคนใหม่ในบรรทัดเดียว
    const to = await staffLabel(tx, employeeId);
    const from = previous?.assigned_to ? await staffLabel(tx, previous.assigned_to) : null;
    const detail = from && from !== to ? `เปลี่ยนผู้รับผิดชอบจาก ${from} เป็น ${to}` : `มอบหมายให้ ${to}`;
    await logEvent(tx, caseId, 'assigned', detail + movedNote(moved, to), actor);
  });

  return findById(caseId);
}

/**
 * เริ่มให้บริการ — ตรวจสถานะ 'assigned' ซ้ำหลังล็อกเคสใน transaction
 * บันทึกเวลาเริ่มจริง และเติม start_date เป็นวันนี้ถ้ายังไม่เคยกรอกไว้
 */
export async function start(caseId, actor) {
  await transaction(async (tx) => {
    await caseForTransition(tx, caseId, ['assigned']);
    await tx.run(
      `UPDATE cases
       SET status = 'in_progress',
           started_at = ${NOW},
           start_date = COALESCE(start_date, to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD')),
           updated_at = ${NOW}
       WHERE case_id = :case_id`,
      { case_id: caseId },
    );
    await logEvent(tx, caseId, 'started', 'เริ่มให้บริการ', actor);
  });

  return findById(caseId);
}

/** ยกเลิกเคส — เก็บพนักงานที่เคยรับและเหตุผลไว้เป็นประวัติ ไม่ล้างทิ้ง */
/** ป้ายของใบร่างที่ระบบยกเลิกให้ตอนยกเลิกเคส — reopen คืนเฉพาะใบที่มีป้ายนี้และเวลาตรงกับการยกเลิกเคสครั้งนั้น */
const AUTO_CANCEL_INVOICE_REASON = 'ระบบยกเลิกอัตโนมัติ — เคสถูกยกเลิก';

/**
 * แจ้งพนักงาน/ญาติว่ากะที่ยังไม่ถึงวันถูกยกเลิกตามเคส (ยกเลิก/ปิดเคส) — ตรวจ 13 พ.ย. 2569
 * ยกเลิกทีละกะแจ้งผ่าน recordVisitChange อยู่แล้ว (ดร.ธงชัย 2 พ.ย. 2569) แต่ยกเลิกทั้งเคสอัปเดตกะแบบรวบเลยข้ามไป
 * พนักงานที่ได้เตือน "พรุ่งนี้" ไปแล้วจึงยังเดินทางไป และญาติยังรอ · กะในอดีต (ขาดงาน) ไม่แจ้ง
 * ผู้เรียกต้อง await ensureVisitChangeTable() ก่อนเปิด transaction
 */
async function announceDroppedVisits(tx, caseId, visits, reason) {
  const today = isoDateTH(new Date());
  for (const v of visits) {
    if (v.visit_date < today) continue;
    await recordVisitChange(tx, caseId, v.visit_id, { ...v, status: 'scheduled' }, { status: 'cancelled' }, ['status'], {
      reason: reason || null,
    });
  }
}

export async function cancel(caseId, reason, actor, reasonId = null) {
  await ensureVisitChangeTable();
  await ensureCategories(); // คอลัมน์ cancel_reason_id (categories/repo.js)
  await transaction(async (tx) => {
    await caseForTransition(tx, caseId, ACTIVE_CASE_STATES);
    await tx.run(
      `UPDATE cases
       SET status = 'cancelled',
           cancelled_at = ${NOW},
           cancel_reason = :reason,
           cancel_reason_id = :reason_id,
           updated_at = ${NOW}
       WHERE case_id = :case_id`,
      { case_id: caseId, reason: reason ?? null, reason_id: reasonId },
    );
    /* กะที่ยังไม่ได้ไปทำต้องถูกยกเลิกตามไปด้วย — ไม่งั้นมันค้างอยู่บนปฏิทินและในรายการงานของพนักงาน
       ทั้งที่เคสถูกยกเลิกไปแล้ว คนที่เปิดตารางงานดูจะเดินทางไปบ้านลูกค้าที่ยกเลิกไปแล้วจริงๆ

       ไม่แตะกะที่เช็คอินไปแล้ว: นั่นคือการทำงานที่เกิดขึ้นจริงและเป็นฐานค่าจ้าง ต้องคงไว้ตามเดิม */
    const cancelledVisits = await tx.all(
      `UPDATE case_visits
       SET status = 'cancelled', auto_cancelled_at = ${NOW}, updated_at = ${NOW},
           partner_id = NULL, partner_status = NULL  -- หลุดจากรายการงานของพาร์ทเนอร์ (เปิดเคสคืนแล้วกะกลับมาเป็นของ KIN)
       WHERE case_id = :case_id AND status <> 'cancelled' AND check_in_at IS NULL
       RETURNING visit_id, visit_date, planned_start, planned_end, assigned_to`,
      { case_id: caseId },
    );
    const n = cancelledVisits.length;
    await announceDroppedVisits(tx, caseId, cancelledVisits, reason || 'ยกเลิกเคส');

    /* ใบแจ้งหนี้ร่างของเคสนี้ (ยังไม่ส่งลูกค้า ไม่มีเงินเข้า) ยกเลิกตามไปด้วย — เคยค้างไว้แล้วกดออกใบ/รับเงินได้
       ทั้งที่เคสถูกยกเลิกแล้ว · ใบที่ออกไปแล้วหรือรับเงินมาแล้วไม่แตะ (เป็นเอกสารที่ลูกค้าถืออยู่ ต้องจัดการที่ใบเอง) */
    /* (ตรวจ 11 พ.ย. 2569) ติดป้ายว่า "ระบบยกเลิกตามเคส" + เวลาเดียวกับเคส — เปิดเคสกลับแล้วคืนใบพวกนี้ได้ (ดู reopen)
       เดิมไม่ติดป้าย: แบ่งมัดจำไว้ (มัดจำจ่ายแล้ว · ส่วนที่เหลือยังร่าง) → ยกเลิกเคส → ใบส่วนที่เหลือถูกยกเลิก
       → เปิดเคสกลับ ใบไม่กลับมา และไม่มีอะไรเตือนว่าเงินก้อนนั้นไม่มีใบเก็บแล้ว
       ไม่แตะใบร่างที่เป็นงวดหนึ่งของแผนวางบิลซึ่งอีกงวดออก/รับเงินไปแล้ว — ยกเลิกครึ่งแผนแล้วยอดสองใบไม่รวมเท่ายอดเต็ม
       (กติกาเดียวกับ cancelPlanPart) ปล่อยให้คนตัดสินที่ใบเอง หน้าใบแจ้งหนี้ขึ้นป้าย "เคสถูกยกเลิก" อยู่แล้ว */
    const draftsCancelled = await tx.run(
      `UPDATE invoices
       SET status = 'cancelled', cancel_reason = :auto_reason, cancelled_at = ${NOW},
           cancelled_by = :by, cancelled_by_name = :by_name, updated_at = ${NOW}
       WHERE case_id = :case_id AND status = 'draft'
         AND NOT EXISTS (SELECT 1 FROM invoice_payments ip WHERE ip.invoice_id = invoices.invoice_id)
         AND NOT EXISTS (
           SELECT 1 FROM invoices sib
           WHERE sib.invoice_id <> invoices.invoice_id
             AND COALESCE(sib.parent_invoice_id, sib.invoice_id) = COALESCE(invoices.parent_invoice_id, invoices.invoice_id)
             AND (invoices.parent_invoice_id IS NOT NULL OR sib.parent_invoice_id IS NOT NULL)
             AND (sib.status IN ('issued', 'paid')
                  OR EXISTS (SELECT 1 FROM invoice_payments sp WHERE sp.invoice_id = sib.invoice_id)))`,
      { case_id: caseId, auto_reason: AUTO_CANCEL_INVOICE_REASON, by: actor?.employee_id ?? null, by_name: actor?.name ?? null },
    );

    const dropped = (Number(n) > 0 ? ` — ยกเลิกกะที่ยังไม่ได้ไป ${Number(n)} กะด้วย` : '')
      + (draftsCancelled > 0 ? ` — ยกเลิกใบแจ้งหนี้ร่าง ${draftsCancelled} ใบ` : '');
    await logEvent(
      tx,
      caseId,
      'cancelled',
      (reason ? `ยกเลิกเคส — ${reason}` : 'ยกเลิกเคส') + dropped,
      actor,
    );
  });

  return findById(caseId);
}

// ---------- ทีมพนักงานของเคส (นอกเหนือจากผู้รับผิดชอบหลัก) ----------

/** คนในทีม พร้อมข้อมูลติดต่อ — เรียงตามลำดับที่ถูกเพิ่มเข้ามา */
export function listTeam(caseId) {
  return sql.all(
    `SELECT t.employee_id, t.added_at,
            e.first_name || ' ' || e.last_name AS name,
            e.nickname, e.position, e.phone
     FROM case_team t
     JOIN employees e ON e.employee_id = t.employee_id
     WHERE t.case_id = :id
     ORDER BY t.added_at, t.employee_id`,
    { id: caseId },
  );
}

/**
 * เพิ่มคนเข้าทีม — คนที่เป็นผู้รับผิดชอบหลักอยู่แล้วไม่ต้องเพิ่มซ้ำ (คืน false ให้ route ตอบ 409)
 * กดซ้ำ/สองคนกดพร้อมกันได้แถวเดียวเสมอ (PRIMARY KEY คุมไว้ + ON CONFLICT DO NOTHING)
 */
export async function addTeamMember(caseId, employeeId, actor) {
  return transaction(async (tx) => {
    const row = await caseForTransition(tx, caseId, ACTIVE_CASE_STATES);
    if (row?.assigned_to === employeeId) return false;

    const added = await tx.run(
      `INSERT INTO case_team (case_id, employee_id, added_by)
       VALUES (:case_id, :employee_id, :actor)
       ON CONFLICT DO NOTHING`,
      { case_id: caseId, employee_id: employeeId, actor: actor?.employee_id ?? null },
    );
    if (added === 0) return false; // อยู่ในทีมอยู่แล้ว

    await logEvent(tx, caseId, 'assigned', `เพิ่ม ${await staffLabel(tx, employeeId)} เข้าทีมดูแลเคส`, actor);
    return true;
  });
}

/** นำคนออกจากทีม — ไม่แตะผู้รับผิดชอบหลัก (คนหลักถอดด้วย unassign เท่านั้น) */
/**
 * นำคนออกจากทีม — คืน false ถ้าไม่ได้อยู่ในทีม · ไม่งั้นคืน { moved } = กะข้างหน้าที่ย้ายไปให้คนหลัก
 * (route แจ้งคนหลักว่าได้กะเพิ่ม — เดิมคนหลักรับกะไปเงียบๆ ไม่มีใครบอก · ตรวจ 11 พ.ย. 2569)
 */
export async function removeTeamMember(caseId, employeeId, actor) {
  await ensureVisitReminderColumns();
  return transaction(async (tx) => {
    // Serialize with unassign, which may promote this member to lead worker.
    const row = await caseForTransition(tx, caseId, [...ACTIVE_CASE_STATES, 'closed', 'cancelled']);
    const removed = await tx.run(
      'DELETE FROM case_team WHERE case_id = :case_id AND employee_id = :employee_id',
      { case_id: caseId, employee_id: employeeId },
    );
    if (removed === 0) return false;

    /* กะที่ระบบยกเลิกให้ตอนปิด/ยกเลิกเคส ซึ่งยังเป็นชื่อคนนี้ — ปล่อยว่างไว้ ไม่งั้นเปิดเคสกลับแล้วคนที่ถูกถอดได้กะคืน
       (reopen ตรวจคนในกะอีกชั้นอยู่แล้ว ตรงนี้กันอีกทางให้ข้อมูลไม่ค้างชื่อคนที่ไม่อยู่ในเคสแล้ว) */
    await tx.run(
      `UPDATE case_visits SET assigned_to = NULL, updated_at = ${NOW}
       WHERE case_id = :case_id AND assigned_to = :emp AND auto_cancelled_at IS NOT NULL
         AND status = 'cancelled' AND check_in_at IS NULL`,
      { case_id: caseId, emp: employeeId },
    );

    // คนที่ออกจากทีมไม่ควรมีงานข้างหน้าของเคสนี้ค้างอยู่ — คืนให้คนหลักของเคส (ไม่มีคนหลัก = ปล่อยว่างรอจัดคน)
    const moved = await moveFutureVisits(tx, caseId, { from: employeeId, to: row.assigned_to });
    const lead = row.assigned_to ? await staffLabel(tx, row.assigned_to) : null;

    await logEvent(
      tx,
      caseId,
      'unassigned',
      `นำ ${await staffLabel(tx, employeeId)} ออกจากทีมดูแลเคส` + movedNote(moved, lead),
      actor,
    );
    return { moved: row.assigned_to ? moved : [] };
  });
}

export async function unassign(caseId, actor) {
  await ensureVisitReminderColumns();
  await transaction(async (tx) => {
    const previous = await caseForTransition(tx, caseId, ACTIVE_CASE_STATES);

    /* ยังมีคนในทีมอยู่ = เคสนี้ยังมีคนดูแล ไม่ใช่เคสไร้คน — เลื่อนคนที่อยู่มานานที่สุดขึ้นเป็นหลัก
       ถ้าปล่อยให้ assigned_to ว่างทั้งที่ทีมยังอยู่ สถานะจะกลายเป็น "ยังไม่จับคู่พนักงาน"
       แล้วเคสจะไปโผล่ในคิวรอจับคู่ทั้งที่มีคนไปทำงานอยู่จริง */
    const next = await tx.one(
      'SELECT employee_id FROM case_team WHERE case_id = :id ORDER BY added_at, employee_id LIMIT 1',
      { id: caseId },
    );

    const from = previous?.assigned_to ? await staffLabel(tx, previous.assigned_to) : null;

    if (next) {
      await tx.run(
        /* เคสที่ยังไม่จับคู่แต่มีทีมอยู่ (เพิ่มทีมได้ตั้งแต่ยังไม่จับคู่) — มีคนหลักแล้วต้องเป็น assigned
           ไม่งั้นชน CHECK case_status_matches_assignee แล้วตอบ 500 · in_progress คงไว้ตามเดิม (ตรวจ 13 พ.ย. 2569) */
        `UPDATE cases SET assigned_to = :employee_id, assigned_at = ${NOW}, updated_at = ${NOW},
                status = CASE WHEN status = 'unassigned' THEN 'assigned' ELSE status END
         WHERE case_id = :case_id`,
        { case_id: caseId, employee_id: next.employee_id },
      );
      await tx.run('DELETE FROM case_team WHERE case_id = :case_id AND employee_id = :employee_id', {
        case_id: caseId,
        employee_id: next.employee_id,
      });

      // งานข้างหน้าของคนที่ถูกถอด (และกะที่ยังไม่มีคน) ตกเป็นของคนที่ขึ้นมาแทน เหมือนการจับคู่ใหม่
      const to = await staffLabel(tx, next.employee_id);
      const moved = await moveFutureVisits(tx, caseId, {
        from: previous?.assigned_to,
        to: next.employee_id,
        includeUnassigned: true,
      });
      await logEvent(
        tx,
        caseId,
        'assigned',
        `ถอด ${from} ออก และเลื่อน ${to} ขึ้นเป็นผู้รับผิดชอบหลัก` + movedNote(moved, to),
        actor,
      );
      return;
    }

    await tx.run(
      `UPDATE cases
       SET assigned_to = NULL, status = 'unassigned', assigned_at = NULL, updated_at = ${NOW}
       WHERE case_id = :case_id`,
      { case_id: caseId },
    );
    /* ไม่มีใครรับต่อ — กะข้างหน้าของคนที่ถูกถอดกลายเป็น "ยังไม่มีคน" ไม่ใช่ค้างชื่อเขาไว้
       (ค้างไว้ = เขายังเช็คอินเคสที่ไม่ใช่งานตัวเองแล้วได้) จับคู่คนใหม่เมื่อไหร่ assign จะเติมให้เอง */
    const moved = await moveFutureVisits(tx, caseId, { from: previous?.assigned_to, to: null });
    await logEvent(
      tx,
      caseId,
      'unassigned',
      (from ? `ถอด ${from} ออกจากเคส` : 'ยกเลิกการจับคู่') + movedNote(moved, null),
      actor,
    );
  });

  return findById(caseId);
}

/**
 * ของค้างที่ต้องเตือนก่อนปิดเคส
 * upcoming = กะที่นัดไว้ตั้งแต่วันนี้เป็นต้นไปแต่ยังไม่มีใครไป (ปิดเคสแล้วกะพวกนี้จะถูกยกเลิก)
 * open_shifts = กะที่เช็คอินแล้วแต่ยังไม่เช็คเอาท์ (ชั่วโมงและค่าจ้างของกะนั้นจะหายไปจากรายงาน)
 */
export async function pendingShifts(caseId) {
  const row = await sql.one(
    `SELECT COUNT(*) FILTER (WHERE check_in_at IS NULL AND visit_date >= :today) AS upcoming,
            COUNT(*) FILTER (WHERE check_in_at IS NOT NULL AND check_out_at IS NULL) AS open_shifts
     FROM case_visits
     WHERE case_id = :id AND status = 'scheduled'`,
    { id: caseId, today: isoDateTH(new Date()) },
  );
  return { upcoming: Number(row.upcoming), open_shifts: Number(row.open_shifts) };
}

export async function close(caseId, endDate, actor) {
  await ensureVisitChangeTable();
  await transaction(async (tx) => {
    await caseForTransition(tx, caseId, ACTIVE_CASE_STATES);
    /* เดิมตรงนี้ "ตรึงค่าจ้าง" ลงทุกกะที่เช็คอินแล้ว (staff_pay / จำนวนกะที่นัดไว้) เพราะยอดต่อกะ
       เป็นการเกลี่ยสดที่ขยับตามตัวหารได้ตลอด การปิดเคสจึงต้องล็อกตัวเลขไว้ก่อนที่ตัวหารจะเปลี่ยน
       ตอนนี้ไม่มีการเกลี่ยแล้ว — ค่าจ้างเป็นก้อนเดียวที่ผู้จัดการกดปล่อยเอง และยอดที่ปล่อยแล้ว
       เป็นตัวเลขตายตัวตั้งแต่วินาทีที่ปล่อย (ดู releasePay) จึงไม่มีอะไรให้ตรึงอีก */

    // กะที่ยังไม่ถึงวันและไม่มีใครไป = งานที่จะไม่เกิดขึ้นแล้ว ยกเลิกทิ้งไปพร้อมกับการปิดเคส
    // ไม่งั้นปฏิทินเดือนหน้ายังขึ้นกะของเคสที่ปิดไปแล้ว และพนักงานยังเห็นในตารางงานของตัวเอง
    // กะของวันที่ผ่านมาแล้วไม่แตะ — ปล่อยให้ยังเป็น "ขาดงาน" ตามความจริง
    const droppedVisits = await tx.all(
      `UPDATE case_visits
       SET status = 'cancelled', auto_cancelled_at = ${NOW}, updated_at = ${NOW},
           partner_id = NULL, partner_status = NULL  -- เหมือนยกเลิกเคส (partners/)
       WHERE case_id = :case_id AND status = 'scheduled'
         AND check_in_at IS NULL AND visit_date >= :today
       RETURNING visit_id, visit_date, planned_start, planned_end, assigned_to`,
      { case_id: caseId, today: isoDateTH(new Date()) },
    );
    const dropped = droppedVisits.length;
    await announceDroppedVisits(tx, caseId, droppedVisits, 'ปิดเคส');

    await tx.run(
      `UPDATE cases
       SET status = 'closed',
           closed_at = ${NOW},
           end_date = COALESCE(:end_date, end_date),
           updated_at = ${NOW}
       WHERE case_id = :case_id`,
      { case_id: caseId, end_date: endDate ?? null },
    );

    const note = dropped > 0 ? `ปิดเคส · ยกเลิกกะที่ยังไม่ถึงวัน ${dropped} กะ` : 'ปิดเคส';
    await logEvent(tx, caseId, 'closed', note, actor);
  });

  return findById(caseId);
}

/**
 * เปิดเคสที่ปิด/ยกเลิกไปแล้วกลับมา — สถานะกลับไปตามว่ามีพนักงานอยู่หรือไม่
 * กลับไปได้แค่ 'assigned'/'unassigned' เท่านั้น (ต้องกดเริ่มให้บริการใหม่) และล้างร่องรอยการปิด/ยกเลิกทิ้ง
 */
export async function reopen(caseId, actor) {
  await ensureCategories(); // ล้าง cancel_reason_id ด้วย (categories/repo.js)
  await transaction(async (tx) => {
    await caseForTransition(tx, caseId, ['closed', 'cancelled']);

    /* สายต่อเคสต้องมีรอบที่ยังไม่ถูกยกเลิกได้ทีละใบ — renewalSource บังคับตอนสร้าง แต่ตอนเปิดกลับไม่มีใครดู
       เคสจริง: ลูกค้าบอกไม่ต่อ → ยกเลิกเคสรอบ 2 → อีกสองวันลูกค้าเปลี่ยนใจ → แอดมินเปิดเคสรอบใหม่
       (ระบบยอมให้ต่อได้เพราะรอบเดิมถูกยกเลิกแล้ว) → แล้วมีคนไปกด "เปิดเคสใหม่" กับรอบที่ยกเลิกไว้
       ผลคือเคสรอบ 2 ของสัญญาเดียวกันมีสองใบพร้อมกัน ทั้งคู่ลงกะได้ ออกใบแจ้งหนี้ได้ และ
       renewed_to บนเคสแม่โชว์ใบที่สร้างทีหลังใบเดียว อีกใบจึงหายจากสายตาแต่ยังเดินอยู่จริง */
    const twin = await tx.one(
      `SELECT r.case_id FROM cases me
       JOIN cases r ON r.renewed_from = me.renewed_from
       WHERE me.case_id = :id AND me.renewed_from IS NOT NULL
         AND r.case_id <> me.case_id AND r.status <> 'cancelled'
       ORDER BY r.created_at DESC LIMIT 1`,
      { id: caseId },
    );
    if (twin) {
      throw new ApiError(
        409,
        `สายต่อเคสนี้มีรอบที่เปิดอยู่แล้ว (${caseCode(twin.case_id)}) — เปิดเคสนี้กลับมาจะกลายเป็นรอบซ้อนกันสองใบ` +
          ' ถ้าจะใช้ใบนี้แทน ให้ยกเลิกใบนั้นก่อน',
        { existing_case_id: twin.case_id },
      );
    }

    // ค่าก่อนล้าง — ใช้หาใบแจ้งหนี้ที่ระบบยกเลิกให้ตอนยกเลิกเคสครั้งนี้ (ดูด้านล่าง)
    const before = await tx.one('SELECT status, cancelled_at FROM cases WHERE case_id = :id', { id: caseId });

    await tx.run(
      `UPDATE cases
       SET status = CASE WHEN assigned_to IS NULL THEN 'unassigned' ELSE 'assigned' END,
           closed_at = NULL,
           cancelled_at = NULL,
           cancel_reason = NULL,
           cancel_reason_id = NULL,
           updated_at = ${NOW}
       WHERE case_id = :case_id`,
      { case_id: caseId },
    );

    /* เคสนี้ต่อเป็นรอบใหม่ไปแล้ว (ตรวจ 11 พ.ย. 2569) — งานช่วงหลังวันปิดย้ายไปอยู่รอบใหม่แล้ว
       เดิมคืนกะทุกกะที่ถูกยกเลิกตอนปิด → กะวันเดียวกันขึ้นทั้งรอบเก่าและรอบใหม่ พนักงานเห็นงานซ้ำ ได้แจ้งเตือนซ้ำ
       ตอนนี้: มีรอบใหม่ที่ยังไม่ยกเลิก = ไม่คืนกะ (เปิดเคสกลับมาเพื่อแก้ข้อมูล ไม่ใช่เพื่อกลับไปทำงานซ้ำ) */
    const renewal = await tx.one(
      `SELECT case_id FROM cases WHERE renewed_from = :id AND status <> 'cancelled'
       ORDER BY created_at DESC LIMIT 1`,
      { id: caseId },
    );

    /* กะที่ระบบยกเลิกให้ตอนปิด/ยกเลิกเคส (auto_cancelled_at) คืนกลับเป็น "นัดไว้" — เปิดเคสใหม่ส่วนใหญ่
       คือกดปิดผิดหรือลูกค้ากลับมา ถ้าไม่คืน ตารางทั้งเดือนข้างหน้าหายไปแล้วต้องลงใหม่ทีละวัน
       คืนเฉพาะวันนี้เป็นต้นไป (วันที่ผ่านไปแล้วไม่มีใครไปทำย้อนหลังได้) และไม่แตะกะที่คนกดยกเลิกเอง
       ล้างธงทั้งเคสทิ้ง — กะเก่าที่ไม่ได้คืนต้องไม่ถูกคืนตอนปิด–เปิดรอบหน้า

       คนในกะ (ตรวจ 11 พ.ย. 2569): คืนให้คนเดิมเฉพาะคนที่ยังอยู่ในเคส (คนหลัก/ทีม) และยังรับงานได้
       ไม่งั้นคนที่ถูกถอดออกจากเคส/ลาออกระหว่างที่เคสปิด ได้กะคืน เช็คอินได้ และกลับมาเห็นข้อมูลผู้รับบริการ
       คนที่ไม่อยู่แล้ว → กะไปที่คนหลักของเคส (ถ้ายังรับงานได้) ไม่งั้นปล่อยว่างให้จับคู่ใหม่ */
    const ableSql = (col) => `EXISTS (SELECT 1 FROM employees e WHERE e.employee_id = ${col}
                                        AND e.status IN ('active', 'probation') AND e.position = ANY(:front::text[]))`;
    const restored = renewal ? 0 : await tx.run(
      `UPDATE case_visits v
       SET status = 'scheduled',
           assigned_to = CASE
             WHEN (v.assigned_to = c.assigned_to
                   OR EXISTS (SELECT 1 FROM case_team t WHERE t.case_id = v.case_id AND t.employee_id = v.assigned_to))
                  AND ${ableSql('v.assigned_to')} THEN v.assigned_to
             WHEN c.assigned_to IS NOT NULL AND ${ableSql('c.assigned_to')} THEN c.assigned_to
             ELSE NULL
           END,
           updated_at = ${NOW}
       FROM cases c
       WHERE c.case_id = v.case_id
         AND v.case_id = :case_id AND v.auto_cancelled_at IS NOT NULL AND v.status = 'cancelled'
         AND v.check_in_at IS NULL AND v.visit_date >= :today`,
      { case_id: caseId, today: isoDateTH(new Date()), front: FRONT_POSITIONS },
    );
    await tx.run(
      'UPDATE case_visits SET auto_cancelled_at = NULL WHERE case_id = :case_id AND auto_cancelled_at IS NOT NULL',
      { case_id: caseId },
    );

    /* ใบแจ้งหนี้ร่างที่ระบบยกเลิกให้ตอนยกเลิกเคสครั้งนี้ คืนกลับเป็นร่าง (ตรวจ 11 พ.ย. 2569)
       เช่น ใบส่วนที่เหลือของแผนมัดจำ — ไม่คืน = เงินก้อนนั้นไม่มีใบเก็บ และไม่มีอะไรเตือน
       ระหว่างที่เคสถูกยกเลิก ออกใบใหม่ไม่ได้ (POST /api/invoices กันไว้) คืนแล้วจึงไม่ซ้ำกับใบอื่น */
    const invoicesRestored = before?.status === 'cancelled' && before.cancelled_at
      ? await tx.run(
        `UPDATE invoices
         SET status = 'draft', cancel_reason = NULL, cancelled_at = NULL,
             cancelled_by = NULL, cancelled_by_name = NULL, updated_at = ${NOW}
         WHERE case_id = :case_id AND status = 'cancelled'
           AND cancel_reason = :auto_reason AND cancelled_at = :cancelled_at`,
        { case_id: caseId, auto_reason: AUTO_CANCEL_INVOICE_REASON, cancelled_at: before.cancelled_at },
      )
      : 0;

    const notes = [
      restored > 0 && `คืนกะที่ถูกยกเลิกตอนปิดเคส ${restored} กะ`,
      renewal && `ไม่คืนกะที่ถูกยกเลิกตอนปิดเคส เพราะต่อเป็นรอบใหม่แล้ว (${caseCode(renewal.case_id)})`,
      invoicesRestored > 0 && `คืนใบแจ้งหนี้ร่างที่ถูกยกเลิกตามเคส ${invoicesRestored} ใบ`,
    ].filter(Boolean);
    await logEvent(tx, caseId, 'reopened', ['เปิดเคสใหม่', ...notes].join(' · '), actor);
  });

  return findById(caseId);
}

/**
 * กะที่มีการเช็คอินจริงในเคสนี้ — ของที่จะหายไปพร้อมกับการลบเคส (case_visits เป็น ON DELETE CASCADE)
 * ใช้เตือนก่อนลบ: เวลาทำงาน รูปเซลฟี่ และค่าจ้างที่อนุมัติไปแล้วอยู่ในแถวพวกนี้ทั้งหมด
 */
export async function attendedVisitCount(caseId) {
  const row = await sql.one(
    'SELECT COUNT(*) AS n FROM case_visits WHERE case_id = :id AND check_in_at IS NOT NULL',
    { id: caseId },
  );
  return Number(row.n);
}

/** ข้อมูลด้านการดูแล/ญาติที่ CASCADE หายไปกับเคส — ใช้ทำคำเตือนก่อนยืนยัน force */
export async function deletionBlockers(caseId) {
  const row = await sql.one(
    `SELECT
       (SELECT COUNT(*) FROM case_visits v WHERE v.case_id = :id AND v.check_in_at IS NOT NULL) AS attended_visits,
       (SELECT COUNT(*) FROM case_reports r WHERE r.case_id = :id) AS reports,
       (SELECT COUNT(*) FROM case_reports r WHERE r.case_id = :id AND r.wound_photo_data IS NOT NULL) AS report_photos,
       (SELECT COUNT(*) FROM case_family_links l WHERE l.case_id = :id) AS family_links,
       (SELECT COUNT(*) FROM case_family_messages m WHERE m.case_id = :id) AS family_messages`,
    { id: caseId },
  );
  return Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)]));
}

/**
 * ลบเคส — ยกเว้นเคสที่ปล่อยค่าจ้างไปแล้ว ซึ่ง ?force=true ก็ข้ามไม่ได้
 *
 * case_payouts เป็น ON DELETE CASCADE และ payroll_payout_lines ก็ cascade ต่อจากมันอีกชั้น
 * ลบเคสจึงลบหลักฐานว่าจ่ายใครไปเท่าไหร่ รวมถึงบรรทัดในรอบจ่ายที่จ่ายเงินออกไปแล้วจริง —
 * สลิปกับยอดในรอบจะไม่ตรงกันอีกเลย ต้องยกเลิกค่าจ้างก้อนนั้นก่อน (ซึ่ง cancelPayout กันก้อนที่จ่ายแล้วไว้เอง)
 *
 * ตรวจกับลบใน transaction เดียวโดยล็อกแถวเคสไว้ — releasePay ล็อกแถวเดียวกัน (FOR UPDATE)
 * จึงไม่มีจังหวะที่ปล่อยค่าจ้างแทรกเข้ามาระหว่างตรวจกับลบ
 */
export function remove(caseId) {
  return transaction(async (tx) => {
    const found = await tx.one('SELECT case_id FROM cases WHERE case_id = :id FOR UPDATE', { id: caseId });
    if (!found) return { removed: false };

    const { n } = await tx.one('SELECT count(*)::int AS n FROM case_payouts WHERE case_id = :id', { id: caseId });
    if (n > 0) return { removed: false, reason: 'has_payouts', payouts: n };

    await deleteCaseRefs(tx, caseId); // คิวแจ้งเตือนไม่มี FK ลบตาม (ดู lib/caseRefs.js)
    await tx.run('DELETE FROM cases WHERE case_id = :id', { id: caseId });
    return { removed: true };
  });
}

// ---------- วันนัดให้บริการ (case_visits) ----------

/**
 * ค่าจ้างพนักงานไม่ผูกกับกะอีกต่อไป — เป็น "ก้อนเดียวต่อเคส" ที่ผู้จัดการกดปล่อย (ดู releasePay)
 *
 * เดิมมี VISIT_PAY = COALESCE(v.staff_pay, c.staff_pay / จำนวนกะที่นัดไว้) ซึ่งแปลว่า
 * เคส 20,000 นัด 10 ครั้ง = ครั้งละ 2,000 — ไม่ตรงกับวิธีตกลงงานจริง (ตกลงกันเป็นค่าจ้างของงานทั้งชิ้น)
 * และตัวหารขยับได้ตลอด ยอดของกะที่ทำไปแล้วจึงเปลี่ยนย้อนหลังทุกครั้งที่เพิ่ม/ยกเลิกกะ
 *
 * ตอนนี้กะทำหน้าที่เดียวคือบันทึกว่า "ใครไปทำงานวันไหน กี่ชั่วโมง" ซึ่งเป็นฐานของ
 * สัดส่วนการแบ่งตอนปล่อยค่าจ้าง ไม่ใช่ตัวคูณของเงิน
 */

/** กะที่ยังไม่ถูกยกเลิก — กะที่ยกเลิกไม่นับเป็นงานที่ทำจริงทั้งในรายงานและในการแบ่งค่าจ้าง */
export const NOT_CANCELLED = `v.status <> 'cancelled'`;

/** กะทั้งหมดของเคสหนึ่งใบ พร้อมชื่อพนักงานที่นัดไว้ + สถานะเช็คอิน (state คำนวณตอนอ่าน) — เรียงตามวัน/เวลานัด */
export function listVisits(caseId) {
  return sql
    .all(
      `SELECT v.visit_id, v.case_id, v.visit_date, v.status, v.note,
              v.assigned_to, v.planned_start, v.planned_end,
              v.check_in_at, v.check_out_at, v.check_in_distance_m, v.location_flagged, v.location_note,
              v.check_in_late_minutes, v.off_schedule,
              v.pay_status, v.pay_note, v.approved_by_name, v.vn,
              e.first_name || ' ' || e.last_name AS assigned_name,
              e.nickname                          AS assigned_nickname,
              -- ส่งให้พาร์ทเนอร์ (partners/) · ถูกปฏิเสธล่าสุด (กะกลับมาหา KIN)
              v.partner_id, v.partner_status, v.partner_sent_at, pt.name AS partner_name,
              v.partner_rejected_at, v.partner_reject_reason, rpt.name AS partner_rejected_name
       FROM case_visits v
       LEFT JOIN employees e ON e.employee_id = v.assigned_to
       LEFT JOIN partners pt ON pt.partner_id = v.partner_id
       LEFT JOIN partners rpt ON rpt.partner_id = v.partner_rejected_by
       WHERE v.case_id = :id
       ORDER BY v.visit_date, v.planned_start NULLS FIRST, v.visit_id`,
      { id: caseId },
    )
    .then((rows) => rows.map((v) => withVisitState(v)));
}

/**
 * จองกะ — วันเดียวมีได้หลายกะ/หลายคน จึงไม่กันวันซ้ำแล้ว (unique index (case_id, visit_date) ถูกปลดในเฟส 2)
 * ไม่ระบุคนไป = ใช้ผู้รับผิดชอบหลักของเคส (COALESCE กับ cases.assigned_to) — ให้หน้าเดิมที่ส่งแค่ visit_date ยังทำงาน
 */
export async function addVisit(caseId, input) {
  return addVisits(caseId, [input.visit_date], input);
}

/**
 * ช่วงเวลาของกะสำหรับเทียบว่าชนกันไหม — ไม่ระบุเวลา = ถือว่ากินทั้งวัน
 * ตั้งใจให้เตือนเกินไว้ดีกว่าเตือนขาด: กะที่ไม่ระบุเวลาสองกะในวันเดียวกันของคนเดียวกัน
 * คือสิ่งที่ต้องให้คนดูอีกที ไม่ใช่สิ่งที่ระบบควรเงียบไว้
 *
 * เทียบเป็น "นาทีนับจากวันอ้างอิง" ไม่ใช่เทียบข้อความ 'HH:MM' ของวันเดียวกัน —
 * กะดึก 20:00–08:00 (เวลาจบ ≤ เวลาเริ่ม = ข้ามเที่ยงคืน) ถ้าเทียบเป็นข้อความจะได้ช่วงกลับหัว
 * แล้วไม่ชนกับอะไรเลยสักกะ ทั้งที่จริงกินทั้งคืนจนถึงเช้าวันถัดไป
 * นับเป็นนาทีต่อเนื่องข้ามวัน จึงเทียบกับกะของวันถัดไป (และกะดึกของเมื่อวาน) ได้ตรงๆ
 */
const MINUTES = (t) => `(split_part(${t}, ':', 1)::int * 60 + split_part(${t}, ':', 2)::int)`;
const DAY_MINUTES = (date) => `((${date})::date - DATE '2000-01-01') * 1440`;
const START_MIN = (start) => `COALESCE(${MINUTES(start)}, 0)`;
const END_MIN = (start, end) => `(CASE
  WHEN ${end} IS NULL THEN 1440
  WHEN ${start} IS NOT NULL AND ${MINUTES(end)} <= ${MINUTES(start)} THEN ${MINUTES(end)} + 1440
  ELSE ${MINUTES(end)} END)`;
const SPAN = (t) => `(${DAY_MINUTES(`${t}.visit_date`)} + ${START_MIN(`${t}.planned_start`)})`;
const SPAN_END = (t) => `(${DAY_MINUTES(`${t}.visit_date`)} + ${END_MIN(`${t}.planned_start`, `${t}.planned_end`)})`;
/** กะที่อาจชนได้อยู่ภายในวันก่อน–วันนี้–วันถัดไป (กะดึกยาวได้ไม่เกิน 24 ชม.) — เทียบเป็นข้อความให้ index ใช้ได้ */
const NEAR_DAY = (col, date) =>
  `${col} BETWEEN to_char((${date})::date - 1, 'YYYY-MM-DD') AND to_char((${date})::date + 1, 'YYYY-MM-DD')`;

/**
 * กะที่เพิ่งลงไป ชนกับกะอื่นของพนักงานคนเดียวกันหรือเปล่า (รวมข้ามเคส)
 * คืนรายการคู่ที่ชน ไม่ได้บล็อกการบันทึก — บางครั้งจงใจซ้อน (เช่นแวะสองบ้านติดกัน คนละครึ่งชั่วโมง)
 * แต่คนลงตารางต้องรู้ตัว ไม่ใช่มารู้ตอนพนักงานโทรมาบอกว่าไปสองที่พร้อมกันไม่ได้
 */
export function visitConflicts(visitIds) {
  if (visitIds.length === 0) return Promise.resolve([]);

  const slots = visitIds.map((_, i) => `:v${i}`).join(', ');
  const params = Object.fromEntries(visitIds.map((id, i) => [`v${i}`, id]));

  return sql.all(
    `SELECT v.visit_id, v.visit_date, v.planned_start, v.planned_end,
            o.case_id       AS other_case_id,
            o.planned_start AS other_start,
            o.planned_end   AS other_end,
            oc.client_name  AS other_client_name,
            e.first_name || ' ' || e.last_name AS employee_name
     FROM case_visits v
     JOIN case_visits o ON o.assigned_to = v.assigned_to
                       AND ${NEAR_DAY('o.visit_date', 'v.visit_date')}
                       AND o.visit_id   <> v.visit_id
                       AND o.status <> 'cancelled'
     JOIN cases oc     ON oc.case_id = o.case_id
     LEFT JOIN employees e ON e.employee_id = v.assigned_to
     WHERE v.visit_id IN (${slots})
       AND v.status <> 'cancelled'
       AND ${SPAN('v')} < ${SPAN_END('o')}
       AND ${SPAN('o')} < ${SPAN_END('v')}
     ORDER BY v.visit_date, v.visit_id`,
    params,
  );
}

/**
 * ล็อกไม่ให้ลงนัด/กะเกินแพ็กที่ซื้อ
 *   กายภาพ (ผู้ใช้ขอ 16 พ.ย. 2569) — นัดที่ไม่ถูกยกเลิก ≤ จำนวนครั้งของแพ็ก · เดิมเตือนอย่างเดียว (ดร. 26 ต.ค. "อย่าบล็อก")
 *   Homecare (ผู้ใช้ขอ 16 พ.ย. 2569) — "วัน" ที่มีกะ (ไม่ถูกยกเลิก) ≤ จำนวนวันของรูปแบบบริการ (รายเดือน 30 · หยุด 4 วัน = 26)
 *     นับวันไม่ใช่นับกะ: 24 ชม. แบ่งสองกะสองคนในวันเดียวกัน = หนึ่งวัน
 *   นัดที่ยกเลิกไม่นับ จึงยังลงชดเชยได้ · ซื้อเพิ่ม/รอบถัดไป = ต่อเคสใหม่
 * ใช้แบบ "ก่อน–หลัง" ในทรานแซกชันเดียวกับการเขียน (ล็อกแถวเคสไว้แล้ว): หลังเขียนเกินเพดาน และมากกว่าก่อนเขียน = ปฏิเสธ (ย้อนทั้งชุด)
 *   เคสที่เกินอยู่ก่อนมีการล็อกยังแก้/ยกเลิก/ย้ายนัดเดิมได้ — แค่เพิ่มให้เกินกว่าเดิมไม่ได้
 * ensureFormatDays ต้องเรียกก่อนเปิดทรานแซกชัน (ALTER ระหว่างล็อกแถว = รอตัวเอง)
 */
async function quotaUsage(tx, caseId) {
  const row = await tx.one(
    `SELECT (c.physio_package_id IS NOT NULL) AS physio, c.carried_used,
            /* × จำนวนแพ็กที่ซื้อ (17 พ.ย. 2569) — รายเดือน × 2 = 60 วัน · แพ็ก 10 ครั้ง × 2 = 20 ครั้ง */
            CASE WHEN c.physio_package_id IS NOT NULL THEN pp.sessions ELSE f.days END * c.pkg_quantity AS cap,
            (SELECT COUNT(*) FROM case_visits v WHERE v.case_id = c.case_id AND v.status <> 'cancelled')::int AS visits,
            (SELECT COUNT(DISTINCT v.visit_date) FROM case_visits v WHERE v.case_id = c.case_id AND v.status <> 'cancelled')::int AS days
     FROM cases c
     LEFT JOIN physio_packages pp ON pp.physio_package_id = c.physio_package_id
     LEFT JOIN pkg_service_formats f ON f.format_id = c.pkg_format_id
     WHERE c.case_id = :id`,
    { id: caseId },
  );
  const cap = Number(row?.cap) || 0;
  const physio = Boolean(row?.physio);
  /* เคสกลางทาง: ครั้ง/วันที่ใช้ไปก่อนเข้าระบบนับเป็นของที่ใช้แล้ว (10 ครั้ง ใช้ไป 5 = ลงนัดได้อีก 5) */
  const carried = Number(row?.carried_used ?? 0);
  return { cap, physio, used: (physio ? Number(row.visits) : Number(row.days)) + carried, unit: physio ? 'ครั้ง' : 'วัน' };
}

function assertWithinQuota(before, after) {
  if (!after.cap || after.used <= after.cap || after.used <= before.used) return;
  const room = Math.max(0, after.cap - before.used);
  const adding = after.used - before.used;
  const did = after.physio ? 'ลงนัดแล้ว' : 'ลงกะแล้ว';
  throw new ApiError(
    409,
    room === 0
      ? `${after.physio ? 'ลงนัด' : 'ลงกะ'}ครบ ${after.cap} ${after.unit}ของแพ็กเกจแล้ว — ลบ/ยกเลิก${after.physio ? 'นัด' : 'วัน'}เดิมก่อน หรือต่อเคสรอบใหม่`
      : `แพ็กเกจนี้มี ${after.cap} ${after.unit} ${did} ${before.used} ${after.unit} — ลงเพิ่มได้อีก ${room} ${after.unit} (เพิ่มมา ${adding} ${after.unit})`,
  );
}

/**
 * ลงกะหลายวันในครั้งเดียว — ตัวหลักของทั้งการกดวันเดียวบนปฏิทินและการสร้างเป็นช่วง
 *
 * ข้ามวันที่มีกะ "เหมือนกันเป๊ะ" อยู่แล้ว (คนเดียวกัน เวลาเดียวกัน) เพราะการกดสร้างช่วงซ้ำ
 * เป็นเรื่องปกติเวลาต่อตารางเดือนถัดไป ไม่ควรได้กะซ้อนสองใบโดยไม่รู้ตัว
 * ส่วนกะคนละเวลา/คนละคนในวันเดียวกันยังลงได้ตามปกติ (ตั้งใจให้ทำได้ตั้งแต่ระบบกะเฟส 2)
 */
/* partner = { partner_id, partner_rate, partner_english, sent_by } (partners/repo.js partnerRateOf) — ลงนัดแบบ "ส่งให้พาร์ทเนอร์" ในคำสั่งเดียว:
   ไม่มีคน (ไม่เติมผู้รับผิดชอบเคส) + partner_status pending · ผลมี inserted_ids ให้ผู้เรียกแจ้งหัวหน้าบริษัทต่อ */
export async function addVisits(caseId, dates, { assigned_to, planned_start, planned_end, staff_pay, note, partner = null } = {}) {
  await ensureFormatDays(); // คอลัมน์ pkg_service_formats.days ต้องมีก่อนเปิดทรานแซกชัน (ตัวล็อกจำนวนวันอ่านมัน)
  await ensureAddonLink(); // cases.pkg_quantity — ตัวล็อกคูณเพดานด้วยจำนวนแพ็ก
  /* ตรวจซ้ำ + ลงนัด + ออก VN ในทรานแซกชันเดียว โดยล็อกแถวเคสไว้ก่อน (ตรวจ Codex 30 ต.ค. 2569 ข้อ 5)
     เดิมตรวจซ้ำนอกทรานแซกชัน — กดเบิ้ล/สองแท็บพร้อมกัน ทั้งคู่เห็นว่ายังไม่มีแล้ว insert ซ้อนได้
     ตอนนี้คำขอที่สองต้องรอคำขอแรก commit ก่อน แล้วจะเห็นนัดที่เพิ่งลงและข้ามไปเอง */
  const result = await transaction(async (tx) => {
    const kase = await tx.one('SELECT assigned_to, status FROM cases WHERE case_id = :id FOR UPDATE', { id: caseId });
    /* route ตรวจสถานะจากแถวที่อ่านก่อนได้ล็อก — มีคนกดปิด/ยกเลิกเคสพร้อมกัน คำขอนี้รอล็อกแล้วลงกะ
       เข้าเคสที่จบไปแล้วได้ (ลบทิ้งก็ไม่ได้ เพราะลบกะของเคสที่จบแล้วไม่ได้) จึงตรวจซ้ำหลังล็อก · ตรวจ 13 พ.ย. 2569 */
    if (!kase) throw new ApiError(404, 'ไม่พบเคสนี้');
    if (kase.status === 'closed' || kase.status === 'cancelled') {
      throw new ApiError(409, 'เคสนี้จบไปแล้ว — ต้องเปิดเคสใหม่ก่อนจึงจะลงกะเพิ่มได้');
    }
    const existing = await tx.all(
      `SELECT visit_date, assigned_to, planned_start FROM case_visits WHERE case_id = :id AND status <> 'cancelled'`,
      { id: caseId },
    );
    // ไม่ระบุคน = ผู้รับผิดชอบหลักของเคส ต้องเทียบด้วยคนคนนั้น ไม่งั้นกดซ้ำแล้วได้กะซ้อน · ส่งพาร์ทเนอร์ = ไม่มีคน
    const who = partner ? null : assigned_to ?? kase?.assigned_to ?? null;
    const seen = new Set(existing.map((v) => `${v.visit_date}|${v.assigned_to ?? ''}|${v.planned_start ?? ''}`));

    const fresh = dates.filter((d) => !seen.has(`${d}|${who ?? ''}|${planned_start ?? ''}`));
    if (fresh.length === 0) return { rows: [], skipped: dates.length };
    const quotaBefore = await quotaUsage(tx, caseId);

    const params = {
      case_id: caseId,
      assigned_to: assigned_to ?? null,
      planned_start: planned_start ?? null,
      planned_end: planned_end ?? null,
      staff_pay: staff_pay ?? null,
      note: note ?? null,
      partner_id: partner?.partner_id ?? null,
      partner_rate: partner?.partner_rate ?? null,
      partner_english: partner?.partner_english ?? null,
      partner_sent_by: partner?.sent_by ?? null,
    };
    const owner = partner ? 'NULL' : 'COALESCE(:assigned_to, (SELECT assigned_to FROM cases WHERE case_id = :case_id))';
    const values = fresh.map((d, i) => {
      params[`d${i}`] = d;
      return `(:case_id, :d${i}, ${owner}, :planned_start, :planned_end, :staff_pay, :note,
               CAST(:partner_id AS integer), ${partner ? `'pending'` : 'NULL'}, CAST(:partner_rate AS numeric),
               CAST(:partner_english AS numeric), ${partner ? 'now()' : 'NULL'}, :partner_sent_by)`;
    });

    // ลงนัดแล้วออก VN ในทรานแซกชันเดียวกัน — นัดที่ได้มาต้องมีเลขเสมอ (ดู visitNumbers.js)
    const rows = await tx.all(
      `INSERT INTO case_visits (case_id, visit_date, assigned_to, planned_start, planned_end, staff_pay, note,
                                partner_id, partner_status, partner_rate, partner_english, partner_sent_at, partner_sent_by)
       VALUES ${values.join(', ')}
       RETURNING visit_id`,
      params,
    );
    // เกินแพ็ก (กายภาพนับนัด · Homecare นับวัน) = โยน error ย้อนทั้งชุด ไม่ลงบางส่วน
    assertWithinQuota(quotaBefore, await quotaUsage(tx, caseId));
    await issueForVisits(tx, caseId, rows.map((r) => r.visit_id));
    // ส่งพาร์ทเนอร์: จดประวัติ + แจ้งหัวหน้าในคำสั่งเดียวกัน — แจ้งไม่ได้ = ไม่ลงนัด (ไม่ค้างนัดที่ไม่มีใครรู้)
    if (partner?.after) await partner.after(tx, rows.map((r) => r.visit_id));
    return { rows, skipped: dates.length - fresh.length };
  });

  const inserted = result.rows;
  return {
    visits: await listVisits(caseId),
    inserted_ids: inserted.map((r) => r.visit_id),
    added: inserted.length,
    skipped: result.skipped,
    conflicts: inserted.length ? await visitConflicts(inserted.map((r) => r.visit_id)) : [],
  };
}

/** แปลงรายการค่า (วัน/รหัสกะ) เป็นพารามิเตอร์ :d0..:dn สำหรับ IN (...) — ตัวแปลง :name ไม่รองรับ array */
function listSlots(values, params = {}) {
  const slots = values.map((v, i) => {
    params[`d${i}`] = v;
    return `:d${i}`;
  });
  return { slots: slots.join(', '), params };
}

/* ข้อความประวัติของการลบกะ — วัน เวลา และคนที่ลงกะไว้ (กะหายไปจากฐานแล้ว ประวัติคือร่องรอยเดียวที่เหลือ) */
function removedDetail(rows) {
  const one = (v) =>
    [v.visit_date, v.planned_start && `${v.planned_start}–${v.planned_end ?? ''}`, v.assigned_to].filter(Boolean).join(' ');
  const shown = rows.slice(0, 10).map(one).join(' · ');
  return `ลบกะ ${rows.length} กะ: ${shown}${rows.length > 10 ? ' …' : ''}`;
}

/**
 * ลบกะของวันที่ระบุ — ใช้ตอนลงตารางผิด หรือลูกค้าเลื่อนบริการ
 * นัดที่เลยวันแล้ว (ขาดงาน/ยกเลิก) ลบได้ตั้งแต่ 15 ธ.ค. 2569 (ผู้ใช้ขอ) — ลบเงียบ ไม่แจ้งพนักงาน/ญาติ · ประวัติเคสยังจดว่าลบนัดวันไหน
 * กะที่เช็คอินไปแล้วไม่ลบให้ (เป็นบันทึกการทำงานจริงและเป็นฐานค่าจ้าง) — คืนจำนวนที่ข้ามไปให้บอกผู้ใช้
 */
/**
 * ลบกะได้เฉพาะเคสที่ยังเดินอยู่ (ตรวจ 11 พ.ย. 2569) — ล็อกแถวเคสก่อน (ลำดับล็อกเดียวกับเช็คอิน/ปิดเคส)
 * เคสที่ปิด/ยกเลิกแล้ว กะที่เหลือคือฐานของ "ค่าจ้างตามสัดส่วน" ของเคสที่ยกเลิกกลางคัน (กะที่ไป ÷ กะที่นัดทั้งหมด)
 * เดิมลบกะที่ถูกยกเลิกทิ้งได้ → ตัวหารเหลือเท่ากะที่ไปจริง → ระบบเสนอจ่ายเต็มยอดเหมาทั้งที่ทำไม่ครบ
 * จะเปลี่ยนนัดของเคสที่จบแล้วต้องเปิดเคสกลับมาก่อน (กติกาเดียวกับลงกะเพิ่ม)
 */
async function lockCaseForVisitDelete(tx, caseId) {
  const row = await tx.one('SELECT status FROM cases WHERE case_id = :id FOR UPDATE', { id: caseId });
  if (!row) throw new ApiError(404, 'ไม่พบเคสนี้');
  if (['closed', 'cancelled'].includes(row.status)) {
    throw new ApiError(409, 'เคสนี้จบไปแล้ว ลบกะไม่ได้ — กะที่เหลือเป็นฐานคิดค่าจ้างตามกะที่ไปจริง (ต้องเปิดเคสกลับมาก่อน)');
  }
}

/* กะที่ลบได้ (ใช้กับ :today) — ยังไม่เช็คอิน หรือเลยวันแล้วแต่ค้างเช็คเอาท์ (ผู้ใช้ขอ 15 ธ.ค. 2569)
   ค้างเช็คเอาท์ = ไม่มีชั่วโมง/ค่าจ้าง ไม่เข้ารอบจ่ายและใบแจ้งหนี้ (ทั้งสองรับเฉพาะกะที่เช็คเอาท์แล้ว)
   กะที่เช็คเอาท์แล้ว และกะวันนี้ที่กำลังทำอยู่ ยังลบไม่ได้เหมือนเดิม */
const DELETABLE_VISIT = '(check_in_at IS NULL OR (check_out_at IS NULL AND visit_date < :today))';

export async function removeVisitsOn(caseId, dates, actor = null, employeeId = null, { notifyFamily = true } = {}) {
  if (dates.length === 0) return { visits: await listVisits(caseId), deleted: 0, kept: 0, past: 0 };

  // employeeId = ลบเฉพาะนัดของคนนี้ (เคสหลายคน) · null = ทุกคนในวันนั้นเหมือนเดิม
  const { slots, params } = listSlots(dates, { id: caseId, today: isoDateTH(new Date()), emp: employeeId });
  const whose = 'AND (CAST(:emp AS text) IS NULL OR assigned_to = :emp)';
  await ensureVisitChangeTable();
  // ลบนัด = แจ้งพนักงาน + ญาติเหมือน "ยกเลิก" (ดร.ธงชัย 2 พ.ย. 2569 ข้อ 1) — เดิมลบเงียบ นักกายภาพยังเดินทางไป ญาติยังรอ
  const deleted = await transaction(async (tx) => {
    await lockCaseForVisitDelete(tx, caseId);
    // นัดที่เลยวันแล้วลบได้ด้วย (ผู้ใช้ขอ 15 ธ.ค. 2569) — ลบแบบเงียบ: recordVisitChange ข้ามนัดในอดีตที่ไม่มีเหตุผลแนบมาเอง
    const gone = await tx.all(
      `DELETE FROM case_visits
       WHERE case_id = :id AND visit_date IN (${slots}) AND ${DELETABLE_VISIT} ${whose}
       RETURNING visit_id, visit_date, planned_start, planned_end, assigned_to, status`,
      params,
    );
    for (const v of gone) await recordVisitChange(tx, caseId, v.visit_id, v, { status: 'cancelled' }, ['status'], { notifyFamily });
    if (gone.length > 0) await logEvent(tx, caseId, 'visit_removed', removedDetail(gone), actor);
    return gone.length;
  });
  const left = await sql.one(
    `SELECT COUNT(*) FILTER (WHERE NOT ${DELETABLE_VISIT}) AS kept
     FROM case_visits
     WHERE case_id = :id AND visit_date IN (${slots}) ${whose}`,
    params,
  );

  return { visits: await listVisits(caseId), deleted, kept: Number(left.kept), past: 0 };
}

/**
 * ยกเลิกนัดที่ลงไว้ทั้งหมดของเคส (ผู้ใช้ขอ 19 พ.ย. 2569 — ปุ่ม "ยกเลิกนัดทั้งหมด" ในตารางนัด)
 * กติกาเดียวกับปุ่ม "ยกเลิก" ทีละนัด: นำนัดที่ยังไม่ถึงวัน (รวมวันนี้) และยังไม่เช็คอินออกจากตาราง
 *   + แจ้งยกเลิกทาง LINE ถึงพนักงานและญาติรายนัด พร้อมเหตุผล (recordVisitChange · กระดิ่งในแอปพนักงาน)
 * ไม่แตะ: นัดที่เช็คอินแล้ว (บันทึกการทำงานจริง/ฐานค่าจ้าง) และนัดที่ผ่านมาแล้ว (ประวัติขาดงาน)
 * ลบแล้วโควตาแพ็กคืนมา ลงนัดใหม่ได้ · employeeId = เฉพาะนัดของคนนี้ (เคสหลายคน กำลังดูตารางของคนเดียว)
 */
export async function removeUpcomingVisits(caseId, actor = null, { reason = null, employeeId = null, notifyFamily = true } = {}) {
  const params = { id: caseId, today: isoDateTH(new Date()), emp: employeeId };
  const whose = 'AND (CAST(:emp AS text) IS NULL OR assigned_to = :emp)';
  await ensureVisitChangeTable();
  const deleted = await transaction(async (tx) => {
    await lockCaseForVisitDelete(tx, caseId);
    const gone = await tx.all(
      `DELETE FROM case_visits
       WHERE case_id = :id AND check_in_at IS NULL AND visit_date >= :today ${whose}
       RETURNING visit_id, visit_date, planned_start, planned_end, assigned_to, status`,
      params,
    );
    gone.sort((a, b) => a.visit_date.localeCompare(b.visit_date));
    for (const v of gone) await recordVisitChange(tx, caseId, v.visit_id, v, { status: 'cancelled' }, ['status'], { reason, notifyFamily });
    if (gone.length > 0) {
      await logEvent(tx, caseId, 'visit_removed', `ยกเลิกนัดทั้งหมด · ${removedDetail(gone)}${reason ? ` · เหตุผล: ${reason}` : ''}${notifyFamily ? '' : ' · ไม่แจ้งญาติ'}`, actor);
    }
    return gone.length;
  });
  // ที่เหลือในตาราง (ไม่ได้ยกเลิกให้) — บอกผู้ใช้ว่าทำไมยังมีนัดค้าง
  const left = await sql.one(
    `SELECT COUNT(*) FILTER (WHERE check_in_at IS NOT NULL AND visit_date >= :today) AS kept
     FROM case_visits WHERE case_id = :id ${whose}`,
    params,
  );
  return { visits: await listVisits(caseId), deleted, kept: Number(left.kept), past: 0 };
}

/**
 * ตรวจล่วงหน้าว่าวันที่เลือกไว้จะชนกับงานอื่นของพนักงานคนนั้นไหม — เรียกก่อนบันทึก
 *
 * ของเดิมรู้ว่าชนก็ต่อเมื่อกดบันทึกไปแล้ว ซึ่งเป็นจังหวะที่แก้ยากที่สุด
 * ไม่ระบุคน = เทียบกับผู้รับผิดชอบหลักของเคส (ตรงกับที่ addVisits จะเติมให้ตอนบันทึกจริง)
 *
 * duplicates = วันที่มีกะ "เหมือนกันเป๊ะ" อยู่แล้ว (คนเดียวกัน เวลาเดียวกัน) — บันทึกไปก็ถูกข้าม
 */
export async function previewVisits(caseId, { dates, assigned_to, planned_start, planned_end }) {
  const who =
    assigned_to ??
    (await sql.one('SELECT assigned_to FROM cases WHERE case_id = :id', { id: caseId }))?.assigned_to ??
    null;
  if (!who || dates.length === 0) return { conflicts: [], duplicates: [] };

  const { slots, params } = listSlots(dates, {
    emp: who,
    p_start: planned_start ?? null,
    p_end: planned_end ?? null,
    self: caseId,
  });

  /* ช่วงของกะที่กำลังจะลง คิดแบบเดียวกับ SPAN/SPAN_END (นาทีต่อเนื่องข้ามวัน) — กะดึกที่ลงวันนี้
     จึงชนกับกะเช้าของพรุ่งนี้ได้ด้วย · visit_date ที่คืนไปคือ "วันที่กำลังจะลง" ไม่ใช่วันของกะที่ชน
     เพราะหน้าจอใช้มันทำเครื่องหมายบนวันที่ผู้ใช้เลือกไว้ */
  const pStart = 'CAST(:p_start AS text)';
  const pEnd = 'CAST(:p_end AS text)';
  const days = dates.map((_, i) => `(CAST(:d${i} AS text))`).join(', ');

  const [conflicts, duplicates] = await Promise.all([
    sql.all(
      `SELECT d.day AS visit_date, o.visit_date AS other_date, o.case_id AS other_case_id,
              o.planned_start AS other_start, o.planned_end AS other_end,
              oc.client_name  AS other_client_name,
              e.first_name || ' ' || e.last_name AS employee_name
       FROM (VALUES ${days}) AS d(day)
       JOIN case_visits o ON ${NEAR_DAY('o.visit_date', 'd.day')}
       JOIN cases oc ON oc.case_id = o.case_id
       LEFT JOIN employees e ON e.employee_id = o.assigned_to
       WHERE o.assigned_to = :emp
         AND o.status <> 'cancelled'
         AND ${SPAN('o')} < ${DAY_MINUTES('d.day')} + ${END_MIN(pStart, pEnd)}
         AND ${DAY_MINUTES('d.day')} + ${START_MIN(pStart)} < ${SPAN_END('o')}
       ORDER BY d.day, o.visit_date`,
      params,
    ),
    sql.all(
      `SELECT visit_date FROM case_visits
       WHERE case_id = :self AND status <> 'cancelled'
         AND assigned_to = :emp
         AND planned_start IS NOT DISTINCT FROM :nullable_start
         AND visit_date IN (${slots})`,
      { ...params, nullable_start: planned_start ?? null },
    ),
  ]);

  const dupDates = new Set(duplicates.map((r) => r.visit_date));

  /* กะที่ "เหมือนกันเป๊ะ" ในเคสเดียวกัน ถูกรายงานเป็น duplicate ไปแล้วและตอนบันทึกจะถูกข้าม
     ถ้าปล่อยให้ขึ้นในรายการชนด้วย จะกลายเป็นเตือนว่า "ชนกับเคสตัวเอง" ซึ่งอ่านแล้วงงและไม่ต้องทำอะไรต่อ
     กะคนละเวลาในเคสเดียวกันยังเตือนตามปกติ (คนเดียวไปสองรอบทับเวลากันไม่ได้จริง) */
  const meaningful = conflicts.filter(
    (c) =>
      !(
        c.other_case_id === caseId &&
        c.other_date === c.visit_date && // กะของวันข้างเคียงที่ชนเพราะข้ามเที่ยงคืน ไม่ใช่ตัวซ้ำ
        dupDates.has(c.visit_date) &&
        (c.other_start ?? null) === (planned_start ?? null)
      ),
  );

  return { conflicts: meaningful, duplicates: [...dupDates] };
}

/** ช่องของกะที่แก้จากหน้านัดหมาย เขียนเป็นชื่อไทยลงประวัติ */
const VISIT_EDIT_LABELS = {
  visit_date: 'วันนัด',
  assigned_to: 'พนักงาน',
  planned_start: 'เวลาเริ่ม',
  planned_end: 'เวลาจบ',
  status: 'สถานะกะ',
  note: 'หมายเหตุ',
  staff_pay: 'ค่าจ้างรายกะ',
};
const VISIT_STATUS_TH = { scheduled: 'นัดไว้', done: 'ไปแล้ว', cancelled: 'ยกเลิก' };

/* กะที่เช็คอินแล้วคือบันทึกการทำงานจริง — ใคร/วันไหน/เวลานัด/สถานะ เป็นฐานของการอนุมัติและค่าจ้าง
   แก้ได้ทางเดียวคือ /adjust ซึ่งเก็บผู้แก้ ดึงการอนุมัติกลับ และกันเคสที่ปล่อยเงินแล้ว
   ปล่อยให้แก้ผ่านเส้นนี้ได้ = เลี่ยงกติกาทั้งชุดนั้นด้วยการกด "บันทึก" ธรรมดา */
const LOCKED_AFTER_CHECK_IN = ['visit_date', 'assigned_to', 'planned_start', 'planned_end', 'status'];

/**
 * แก้นัดหมายของกะ (วัน/คน/เวลา/สถานะ/หมายเหตุ)
 *
 * หน้าเว็บส่งทั้งฟอร์มมาทุกครั้ง จึงตรวจกติกาเฉพาะช่องที่ "ค่าเปลี่ยนจริง" — กะที่เช็คอินแล้ว
 * ยังแก้หมายเหตุได้ตามปกติ ส่งค่าเดิมของช่องอื่นติดมาด้วยก็ไม่ถูกปฏิเสธ
 *
 * ล็อกเคสก่อนแล้วค่อยล็อกกะ — ลำดับเดียวกับเช็คอิน/ปิดเคส ไม่งั้นแก้กะพร้อมกับปิดเคสอาจ deadlock
 * และสถานะเคสที่ตรวจต้องเป็นของหลังได้ล็อก (หน้าที่เปิดค้างไว้อาจเห็นเคสที่ถูกปิดไปแล้ว)
 */
/*
 * opts (partners/repo.js):
 *   keepPartner  ไม่ล้างการส่งให้พาร์ทเนอร์เมื่อเปลี่ยนคน (หัวหน้าพาร์ทเนอร์เลือกคน/ปฏิเสธ · KIN ส่ง/ดึงคืน)
 *                ไม่ส่ง = หลังบ้าน KIN เปลี่ยนคนเองในตารางนัด → ถือว่าดึงกะคืนจากพาร์ทเนอร์
 *   extra        ช่องเพิ่ม (partner_*) เขียนใน transaction เดียวกัน · มีแต่ extra ไม่มีช่องเปลี่ยน ก็ยังเขียน
 *   note         ข้อความต่อท้ายประวัติเคส
 *   guard(v)     ตรวจซ้ำ "หลังล็อกแถวกะแล้ว" — โยน ApiError ถ้าสถานะเปลี่ยนไประหว่างนั้น (กดพร้อมกันสองฝั่ง)
 *   after(tx, v) งานต่อท้าย (ประวัติพาร์ทเนอร์ · แจ้งเตือน) ใน transaction เดียวกัน — พังแล้วย้อนทั้งหมด ไม่ค้างครึ่งเดียว
 */
export async function updateVisit(caseId, visitId, input, actor, opts = {}) {
  // คอลัมน์เตือน LINE ต้องมีก่อนเข้า transaction — ALTER TABLE ระหว่างที่ล็อกกะไว้ = รอตัวเองค้าง
  await ensureVisitReminderColumns();
  await ensureVisitChangeTable();
  await ensureCategories(); // คอลัมน์ case_visits.cancel_reason_id
  await ensureFormatDays(); // ตัวล็อกจำนวนวันของแพ็ก (Homecare) อ่าน pkg_service_formats.days
  await ensureAddonLink(); // cases.pkg_quantity — ตัวล็อกคูณเพดานด้วยจำนวนแพ็ก
  const fields = [
    'visit_date', 'assigned_to', 'planned_start', 'planned_end', 'status', 'note',
    'staff_pay', // ตั้งค่าจ้างเฉพาะกะนี้ — ส่ง null = กลับไปเกลี่ยจากยอดเคสตามปกติ
  ].filter((c) => c in input);

  await transaction(async (tx) => {
    const caseRow = await caseForTransition(tx, caseId, [...ACTIVE_CASE_STATES, 'closed', 'cancelled']);
    const visit = await tx.one(
      `SELECT v.visit_date, v.assigned_to, v.planned_start, v.planned_end, v.status, v.note, v.staff_pay,
              v.check_in_at, v.partner_id, v.partner_status,
              (SELECT COALESCE(SUM(p.amount), 0) FROM case_payouts p WHERE p.case_id = v.case_id) AS released
       FROM case_visits v
       WHERE v.visit_id = :visit_id AND v.case_id = :case_id
       FOR UPDATE OF v`,
      { visit_id: visitId, case_id: caseId },
    );
    if (!visit) throw new ApiError(404, 'ไม่พบกะนี้');
    if (opts.guard) opts.guard(visit);

    // ข้อความว่างกับ null คือ "ไม่มีหมายเหตุ" เหมือนกัน — ไม่นับเป็นการแก้
    const norm = (v) => (v === '' || v === undefined ? null : v);
    const changed = fields.filter((c) => norm(input[c]) !== norm(visit[c]));
    const extra = opts.extra ?? null;
    if (changed.length === 0 && !extra) return;
    if (extra && visit.check_in_at) throw new ApiError(409, 'กะนี้เช็คอินไปแล้ว — เปลี่ยนการส่งให้พาร์ทเนอร์ไม่ได้');

    const locked = changed.filter((c) => LOCKED_AFTER_CHECK_IN.includes(c));
    if (visit.check_in_at && locked.length > 0) {
      throw new ApiError(
        409,
        `กะนี้เช็คอินไปแล้ว แก้${locked.map((c) => VISIT_EDIT_LABELS[c]).join('/')}จากหน้านัดหมายไม่ได้ — ` +
          'ถ้าลงผิดให้ใช้ "แก้กะ" (แก้เวลาเข้า–ออก/สถานะ) ซึ่งบันทึกผู้แก้และส่งกลับไปรออนุมัติ',
      );
    }

    const terminal = ['closed', 'cancelled'].includes(caseRow.status);
    // กติกาเดียวกับการลงกะเพิ่ม (ensureSchedulable) — ย้ายกะไปวันใหม่ในเคสที่จบแล้ว = ลงกะใหม่ที่ไม่มีใครไป
    if (terminal && changed.includes('visit_date')) {
      throw new ApiError(409, 'เคสนี้จบไปแล้ว — ต้องเปิดเคสใหม่ก่อนจึงจะย้ายวันนัดได้');
    }
    if (terminal && changed.includes('status') && input.status !== 'cancelled') {
      throw new ApiError(409, 'เคสนี้จบไปแล้ว — ต้องเปิดเคสใหม่ก่อนจึงจะเปิดกะกลับมาได้');
    }
    /* เปิดนัดที่ยกเลิกกลับมา / ย้ายวัน = อาจเพิ่มนัดหรือวันในแพ็ก — วัดก่อน–หลังการแก้ (ล็อกเคสไว้แล้วใน caseForTransition)
       Homecare: ย้ายกะออกจากวันที่ยังมีอีกกะอยู่ไปวันใหม่ = วันเพิ่มหนึ่งวัน */
    const quotaCheck = changed.includes('visit_date') || (changed.includes('status') && visit.status === 'cancelled' && input.status !== 'cancelled');
    const quotaBefore = quotaCheck ? await quotaUsage(tx, caseId) : null;

    // เหมือน /adjust: เงินออกไปแล้ว สถานะกะ (ไปแล้ว/ยกเลิก) คือที่มาของยอดบนสลิป ขยับทีหลังไม่ได้
    if (changed.includes('status') && Number(visit.released) > 0) {
      throw new ApiError(
        409,
        'เคสนี้ปล่อยค่าจ้างไปแล้ว เปลี่ยนสถานะกะไม่ได้ — ถอนงวดที่ปล่อยคืนที่แท็บ "ปล่อยค่าจ้าง" ก่อน แล้วค่อยแก้',
      );
    }

    const values = { case_id: caseId, visit_id: visitId };
    for (const c of changed) values[c] = input[c] ?? null;
    const sets = changed.map((c) => `${c} = :${c}`);
    /* ยกเลิกพร้อมเหตุผล (11 พ.ย. 2569) — ต่อท้ายหมายเหตุของกะ ไม่ทับของเดิม · ใช้เฉพาะตอนเปลี่ยนเป็นยกเลิกจริง */
    const cancelReason = changed.includes('status') && input.status === 'cancelled' && visit.status !== 'cancelled'
      ? (input.cancel_reason?.trim() || null)
      : null;
    if (cancelReason && !changed.includes('note')) {
      sets.push(`note = CASE WHEN COALESCE(note, '') = '' THEN :cancel_note ELSE note || ' · ' || :cancel_note END`);
      values.cancel_note = `ยกเลิก: ${cancelReason}`;
    }
    // หมวดเหตุผลยกเลิก (ไว้ทำรายงาน) — ตั้งเมื่อยกเลิกจริง · กลับมาเป็นนัดปกติ = ล้างทิ้ง
    if (changed.includes('status')) {
      const cancelling = input.status === 'cancelled' && visit.status !== 'cancelled';
      if (cancelling || input.status !== 'cancelled') {
        sets.push('cancel_reason_id = :cancel_reason_id');
        values.cancel_reason_id = cancelling ? (input.cancel_reason_id ?? null) : null;
      }
    }
    // ย้ายวัน/เวลา/คน = นัดใหม่ → เตือน LINE ใหม่ตามนัดใหม่ (notify/visitReminders.js)
    if (changed.some((c) => ['visit_date', 'planned_start', 'assigned_to'].includes(c)) || (changed.includes('status') && input.status === 'scheduled')) {
      sets.push('remind_day_at = NULL', 'remind_3h_at = NULL', 'remind_family_at = NULL', 'remind_family_3h_at = NULL');
    }
    // คนเปลี่ยนสถานะเองแล้ว = ไม่ใช่กะที่ระบบยกเลิกให้อีกต่อไป ตอนเปิดเคสใหม่ต้องไม่ถูกคืนทับการตัดสินใจนี้
    if (changed.includes('status')) sets.push('auto_cancelled_at = NULL');
    /* หลังบ้านเปลี่ยนคนเองในกะที่ส่งให้พาร์ทเนอร์อยู่ = ดึงคืน (21 พ.ย. 2569 · partners/) — งานหายจากรายการของบริษัทนั้น */
    const pulledFromPartner = changed.includes('assigned_to') && visit.partner_id && !opts.keepPartner;
    if (pulledFromPartner) sets.push('partner_id = NULL', 'partner_status = NULL');
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (!/^partner_[a-z_]+$/.test(k)) throw new Error(`updateVisit: extra ${k} ไม่ใช่ช่องของพาร์ทเนอร์`);
        sets.push(`${k} = :x_${k}`);
        values[`x_${k}`] = v;
      }
    }

    await tx.run(
      `UPDATE case_visits
       SET ${sets.join(', ')}, updated_at = ${NOW}
       WHERE visit_id = :visit_id AND case_id = :case_id`,
      values,
    );
    if (quotaBefore) assertWithinQuota(quotaBefore, await quotaUsage(tx, caseId));
    if (pulledFromPartner) {
      await tx.run(
        `INSERT INTO partner_visit_events (visit_id, case_id, partner_id, kind, employee_id, actor_id, actor_name)
         VALUES (:visit_id, :case_id, :partner_id, 'pulled', :employee_id, :actor_id, :actor_name)`,
        { visit_id: visitId, case_id: caseId, partner_id: visit.partner_id, employee_id: input.assigned_to ?? null,
          actor_id: actor?.employee_id ?? null, actor_name: actor?.name ?? null },
      );
    }
    if (changed.length === 0) {
      if (opts.note) await logEvent(tx, caseId, 'visit_edited', `แก้กะวันที่ ${visit.visit_date} — ${opts.note}`, actor);
      if (opts.after) await opts.after(tx, visit);
      return;
    }

    // บันทึกค่าเดิม → ค่าใหม่ — การย้ายวัน/เปลี่ยนคนของกะคือเรื่องที่ญาติหรือพนักงานโต้แย้งทีหลังได้
    const show = async (c, v) => {
      if (v == null || v === '') return '-';
      if (c === 'assigned_to') return (await staffLabel(tx, v)) ?? v;
      if (c === 'status') return VISIT_STATUS_TH[v] ?? v;
      return String(v);
    };
    const parts = [];
    for (const c of changed) {
      if (c === 'note' || c === 'staff_pay') {
        parts.push(`แก้${VISIT_EDIT_LABELS[c]}`); // ค่าจ้างไม่ลงตัวเลข — HR อ่านประวัติเคสได้
      } else {
        parts.push(`${VISIT_EDIT_LABELS[c]} ${await show(c, visit[c])} → ${await show(c, input[c])}`);
      }
    }
    if (cancelReason) parts.push(`เหตุผล: ${cancelReason}`);
    if (opts.note) parts.push(opts.note);
    if (pulledFromPartner) parts.push('ดึงกะคืนจากพาร์ทเนอร์');
    await logEvent(tx, caseId, 'visit_edited', `แก้กะวันที่ ${visit.visit_date} — ${parts.join(' · ')}`, actor);
    // แจ้ง LINE พนักงาน + ญาติ เมื่อเลื่อน/ยกเลิก/เปลี่ยนคน (notify/visitReminders.js · cron chat.kinorigin.com ส่ง)
    await recordVisitChange(tx, caseId, visitId, visit, input, changed, { reason: cancelReason, notifyFamily: input.notify_family !== false });
    if (opts.after) await opts.after(tx, visit);
  });

  return listVisits(caseId);
}

/**
 * ลบกะทีละใบ — กะที่เช็คอินไปแล้วลบไม่ได้ (ยกเว้นเลยวันแล้วค้างเช็คเอาท์ ดู DELETABLE_VISIT) เงื่อนไขเดียวกับ removeVisitsOn
 * (เป็นบันทึกการทำงานจริง เป็นฐานค่าจ้าง และมีรูปเซลฟี่เป็นหลักฐานติดอยู่)
 * คืน false เมื่อไม่ได้ลบ ให้ชั้น route ตอบ 409 พร้อมบอกเหตุผล
 *
 * นัดที่ยังไม่ถึงวัน: ลบ = แจ้งยกเลิกทาง LINE (ดร.ธงชัย 2 พ.ย. 2569 ข้อ 1) · notifyFamily = false แจ้งเฉพาะพนักงาน
 * นัดที่เลยวันแล้ว (ผู้ใช้ขอ 15 ธ.ค. 2569): ลบได้ แต่ไม่แจ้งใคร — เป็นการล้างตาราง ไม่ใช่การยกเลิกนัดจริง
 *   (ส่ง reason = null ให้ recordVisitChange → นัดในอดีตไม่มีเหตุผล = ข้ามเอง) · เหตุผลยังลงประวัติเคส
 */
export async function removeVisit(caseId, visitId, actor = null, reason = null, { notifyFamily = true } = {}) {
  await ensureVisitChangeTable();
  const today = isoDateTH(new Date());
  return transaction(async (tx) => {
    await lockCaseForVisitDelete(tx, caseId);
    const gone = await tx.one(
      `DELETE FROM case_visits
       WHERE visit_id = :visit_id AND case_id = :case_id AND ${DELETABLE_VISIT}
       RETURNING visit_id, visit_date, planned_start, planned_end, assigned_to, status, check_in_at`,
      { visit_id: visitId, case_id: caseId, today },
    );
    if (!gone) return false;
    const past = gone.visit_date < today;
    if (!past) await recordVisitChange(tx, caseId, visitId, gone, { status: 'cancelled' }, ['status'], { reason, notifyFamily });
    const how = gone.check_in_at ? ' · ค้างเช็คเอาท์ (ไม่แจ้ง)' : past ? ' · นัดที่ผ่านมาแล้ว (ไม่แจ้ง)' : notifyFamily ? '' : ' · ไม่แจ้งญาติ';
    await logEvent(tx, caseId, 'visit_removed', `${removedDetail([gone])}${reason ? ` · เหตุผล: ${reason}` : ''}${how}`, actor);
    return true;
  });
}

// ---------- เช็คอิน/เอาท์ของพนักงานภาคสนาม (case_visits ระดับกะ) ----------
// SELECT นี้ไม่ดึง fee/ราคาใดๆ เลย — ฝั่ง field ไม่เห็นข้อมูลการเงิน (ไม่ต้อง strip ทีหลัง)
const MY_VISIT = `
  SELECT v.visit_id, v.case_id, v.visit_date, v.status AS visit_status, v.note,
         v.assigned_to, v.checked_in_by, v.planned_start, v.planned_end,
         v.check_in_at, v.check_out_at, v.check_in_lat, v.check_in_lng,
         v.check_in_distance_m, v.location_flagged, v.location_note,
         v.check_in_late_minutes, v.off_schedule,
         v.pay_status, v.pay_note,
         (v.check_in_photo_data IS NOT NULL) AS has_photo,
         (SELECT COUNT(*) FROM case_reports r WHERE r.visit_id = v.visit_id)::int AS report_count,
         c.status AS case_status, c.case_type, c.client_name, c.address, c.client_phone,
         c.service_kind, c.start_date, c.end_date,
         c.geo_lat AS case_geo_lat, c.geo_lng AS case_geo_lng, c.geofence_radius_m AS case_radius,
         c.medical_history, c.current_symptoms, c.medical_devices, c.care_goal,
         c.patient_gender, c.patient_age,
         f.name  AS format_name, g.name AS grade_name,
         c.physio_package_id,
         pp.name AS physio_package_name, pp.sessions AS physio_sessions,
         ${PATIENT_LIVE}
  FROM case_visits v
  JOIN cases c ON c.case_id = v.case_id
  LEFT JOIN patients pt           ON pt.patient_id = c.patient_id
  LEFT JOIN pkg_service_formats f ON f.format_id = c.pkg_format_id
  LEFT JOIN pkg_grades g          ON g.grade_id  = c.pkg_grade_id
  LEFT JOIN physio_packages pp    ON pp.physio_package_id = c.physio_package_id
`;

// วันปัจจุบันโซนไทย 'YYYY-MM-DD' — พนักงานอยู่ไทย ปฏิทิน/ขาดงานต้องอิงวันไทย ไม่ใช่ UTC
const isoDateTH = (d) => new Date(d.getTime() + 7 * 3.6e6).toISOString().slice(0, 10);

/**
 * วัน–เวลาปัจจุบันโซนไทยจากนาฬิกาของฐานข้อมูล
 * ใช้ตัวนี้ตัดสินเรื่องเช็คอิน (ถึงวันนัดหรือยัง / สายกี่นาที) เพราะ check_in_at ก็มาจาก now() ของ DB
 * ถ้าไปใช้นาฬิกาของ Node แล้วสองเครื่องเหลื่อมกัน จะได้กะที่ "สายติดลบ" หรือกันเช็คอินผิดวัน
 */
export const serverNowTH = () =>
  sql.one(
    `SELECT to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD') AS date,
            to_char(now() AT TIME ZONE 'Asia/Bangkok', 'HH24:MI')    AS time`,
  );

/* ---------- กะยาว (24 ชม.) — เกณฑ์ "ค้างเช็คเอาท์" และเพดานกดออกเอง ตามความยาวกะที่นัดไว้ (11 พ.ย. 2569) ----------
   เดิมตายตัว: ค้างเกิน 16 ชม. = ผิดปกติ · เกิน 24 ชม. = กดออกเองไม่ได้
   กะ 24 ชม. (แพ็คเกจรายวัน/รายเดือน 24 ชม.) จึงขึ้นป้ายผิดปกติทุกกะตั้งแต่ชั่วโมงที่ 16
   และส่งเวรช้าไปไม่กี่นาทีก็กดเช็คเอาท์ไม่ได้ ปุ่มหายจากหน้า "งานวันนี้" ต้องให้ผู้จัดการแก้ให้ทุกครั้ง
   ตอนนี้: ค้างผิดปกติ = เกินความยาวกะ + 4 ชม. (อย่างน้อย 16 ชม. เหมือนเดิม)
           กดออกเองได้ถึง ความยาวกะ + 6 ชม. (อย่างน้อย 24 ชม. เหมือนเดิม) — กะ 24 ชม. ได้ถึง 30 ชม. */
const STALE_MIN_HOURS = 16;
const STALE_GRACE_HOURS = 4;
const CHECKOUT_GRACE_HOURS = 6;

/** ความยาวกะที่นัดไว้ (ชั่วโมง) จาก planned_start/planned_end 'HH:MM' — ข้ามเที่ยงคืน/เวลาเท่ากัน = +24 ชม. · ไม่ได้นัดเวลา = null */
export function plannedShiftHours(v) {
  const mins = (t) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(t ?? ''));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const s = mins(v?.planned_start);
  const e = mins(v?.planned_end);
  if (s == null || e == null) return null;
  const d = e - s;
  return (d <= 0 ? d + 1440 : d) / 60;
}

/** ค้างเช็คเอาท์เกินกี่ชั่วโมงถือว่าผิดปกติ (สถานะ 'stale') */
export const staleAfterHours = (v) => Math.max(STALE_MIN_HOURS, (plannedShiftHours(v) ?? 0) + STALE_GRACE_HOURS);

/** ฉบับ SQL ของ staleAfterHours (นาที) — v = alias ของ case_visits · รูปแบบเวลาไม่ถูก = ใช้ค่าขั้นต่ำ */
export const staleAfterMinutesSql = (v) => `GREATEST(${STALE_MIN_HOURS * 60}, ${STALE_GRACE_HOURS * 60} + COALESCE(
  CASE WHEN ${v}.planned_start ~ '^[0-9]{1,2}:[0-9]{2}' AND ${v}.planned_end ~ '^[0-9]{1,2}:[0-9]{2}' THEN
    (SELECT CASE WHEN d <= 0 THEN d + 1440 ELSE d END
       FROM (SELECT (split_part(${v}.planned_end, ':', 1)::int * 60 + substr(split_part(${v}.planned_end, ':', 2), 1, 2)::int)
                  - (split_part(${v}.planned_start, ':', 1)::int * 60 + substr(split_part(${v}.planned_start, ':', 2), 1, 2)::int) AS d) x)
  END, 0))`;

/** กดเช็คเอาท์เองได้ภายในกี่ชั่วโมงหลังเช็คอิน — เกินนี้ต้องให้ผู้จัดการแก้เวลาออก */
export const checkOutLimitHours = (v) =>
  Math.max(OPEN_SHIFT_CARRY_HOURS, (plannedShiftHours(v) ?? 0) + CHECKOUT_GRACE_HOURS);

/**
 * สถานะกะที่คำนวณตอนอ่าน (ไม่เก็บใน DB) — จาก timestamps เทียบกับตอนนี้
 * cancelled · done (เช็คเอาท์แล้ว) · working (เช็คอินแล้วยังไม่ออก) · stale (ค้างเช็คเอาท์เกินกะ + 4 ชม. ดู staleAfterHours)
 * · missed (เลยวันแล้วไม่เช็คอิน) · scheduled (รอเช็คอิน)
 * worked_minutes = นาทีที่ทำงานจริง (มีค่าเมื่อเช็คเอาท์แล้วเท่านั้น)
 */
export function withVisitState(v, now = new Date()) {
  const vStatus = v.visit_status ?? v.status; // MY_VISIT ใช้ alias visit_status, listVisits ใช้ status
  let state;
  if (vStatus === 'cancelled') state = 'cancelled';
  else if (v.check_out_at) state = 'done';
  else if (v.check_in_at) state = (now - new Date(v.check_in_at)) / 3.6e6 > staleAfterHours(v) ? 'stale' : 'working';
  else state = v.visit_date < isoDateTH(now) ? 'missed' : 'scheduled';

  const worked =
    v.check_in_at && v.check_out_at
      ? Math.round((new Date(v.check_out_at) - new Date(v.check_in_at)) / 60000)
      : null;

  return { ...v, state, worked_minutes: worked };
}

/** กะเดี่ยว + ข้อมูลเคส/พิกัดที่จำเป็นต่อการเช็คอิน (ownership เช็คที่ route จาก assigned_to) */
export const findVisit = (visitId) =>
  sql.one(`${MY_VISIT} WHERE v.visit_id = :id`, { id: visitId }).then((v) => (v ? withVisitState(v) : null));

/**
 * กะข้ามเที่ยงคืนจะอยู่บนหน้า "งานวันนี้" ต่อได้อีกกี่ชั่วโมงหลังเช็คอิน
 *
 * กว้างกว่าเกณฑ์ 'stale' (16 ชม. ใน withVisitState) โดยตั้งใจ — ช่วงที่คาบเกี่ยวกันแปลว่า
 * กะที่ค้างนานจนผิดปกติจะถูกเห็นทั้งสองทาง (พนักงานยังกดออกเองได้ และขึ้นในรายการต้องตรวจของ admin)
 * ไม่ยาวกว่านี้เพราะ checkOutVisit บันทึกเวลาออกเป็น now() — กะที่ค้างมาหลายวันแล้วมากดออกเอง
 * จะได้ชั่วโมงทำงานเป็นหลักร้อย ซึ่งไหลเข้าสรุปค่าตอบแทนทันที ต้องให้ผู้จัดการแก้เวลาให้แทน
 */
export const OPEN_SHIFT_CARRY_HOURS = 24;
/** เพดานสูงสุดของกะที่ยาวที่สุด (24 ชม. + CHECKOUT_GRACE_HOURS) — ใช้ดึงกะค้างข้ามวันมาก่อน แล้วกรองรายกะด้วย checkOutLimitHours */
const OPEN_SHIFT_MAX_HOURS = 24 + CHECKOUT_GRACE_HOURS;

/**
 * กะของพนักงานคนหนึ่งในวันที่กำหนด — ตารางงาน "วันนี้"
 *
 * carryOpen = เอากะของวันก่อนหน้าที่ "เช็คอินแล้วยังไม่เช็คเอาท์" ติดมาด้วย
 *   เวรกลางคืน 20:00–08:00 ลงเป็นกะของวันที่เริ่ม พอเลยเที่ยงคืน กะนั้นหลุดจากรายการของวันใหม่
 *   พนักงานจึงหาปุ่มเช็คเอาท์ไม่เจอทั้งที่ยังทำงานอยู่ — กะค้างเป็น "เช็คอินแล้วไม่เช็คเอาท์"
 *   ซึ่งไม่ถูกนับเป็นชั่วโมง/จำนวนกะในสรุปค่าตอบแทนและในระดับพนักงานเลย (ดู DONE/WORKED_SHIFT)
 *   การ์ดบนหน้าเว็บรองรับสถานะนี้อยู่แล้ว (มีคำเตือน "ค้างข้ามวัน") แค่ข้อมูลไม่เคยถูกส่งไปถึง
 *
 *   เปิดเฉพาะหน้าที่มีปุ่มเช็คเอาท์ (/my/today) — ห้ามเปิดให้รายการ "พรุ่งนี้"
 *   เพราะ visit_date < พรุ่งนี้ จะลากกะที่ค้างของวันนี้ไปโผล่ในตารางวันพรุ่งนี้ด้วย
 */
export const visitsForEmployeeOn = (employeeId, date, { carryOpen = false } = {}) =>
  sql
    .all(
      `${MY_VISIT}
       WHERE v.assigned_to = :emp
         AND (
           v.visit_date = :date
           ${carryOpen
             ? `OR (v.visit_date < :date
                    AND ${NOT_CANCELLED}
                    AND v.check_in_at IS NOT NULL
                    AND v.check_out_at IS NULL
                    AND v.check_in_at > now() - make_interval(hours => :carry_hours))`
             : ''}
         )
       ORDER BY v.visit_date, v.planned_start NULLS FIRST, v.visit_id`,
      carryOpen
        ? { emp: employeeId, date, carry_hours: OPEN_SHIFT_MAX_HOURS }
        : { emp: employeeId, date },
    )
    .then((rows) => rows
      // กะค้างข้ามวันอยู่บนหน้าได้เท่าที่ยังกดออกเองได้ (ตามความยาวกะ — ดู checkOutLimitHours)
      .filter((v) => v.visit_date === date || !v.check_in_at
        || (Date.now() - new Date(v.check_in_at).getTime()) / 3.6e6 <= checkOutLimitHours(v))
      .map((v) => withVisitState(v)));

/**
 * กะของ "คนที่ทำงานกะนั้นจริง" ในวันที่กำหนด — คนที่ถูกจัดไว้ (assigned_to) หรือคนที่กดเช็คอินแทน (checked_in_by)
 *
 * แยกจาก visitsForEmployeeOn ที่หน้าตารางงานใช้อยู่ (ตรงนั้นต้องเป็น "กะของฉันตามที่ถูกจัด" เท่านั้น
 * ไม่งั้นกะของคนอื่นที่เราไปช่วยเช็คอินจะโผล่ในตารางของเราด้วย) — ที่นี่ใช้กับเส้นรับรายงานจาก LINE
 * ซึ่งต้องรับรายงานจากคนที่ไปทำจริงด้วย ไม่ใช่เฉพาะคนที่ชื่ออยู่บนใบนัด
 */
export const visitsForWorkerOn = (employeeId, date) =>
  sql
    .all(
      `${MY_VISIT} WHERE v.visit_date = :date AND (v.assigned_to = :emp OR v.checked_in_by = :emp)
       ORDER BY v.planned_start NULLS FIRST, v.visit_id`,
      { emp: employeeId, date },
    )
    .then((rows) => rows.map((v) => withVisitState(v)));

/** กะของพนักงานทั้งเดือน (ym = 'YYYY-MM') — ประวัติการมาทำงาน */
export const attendanceForEmployee = (employeeId, ym) =>
  sql
    .all(
      `${MY_VISIT} WHERE v.assigned_to = :emp AND v.visit_date LIKE :ym
       ORDER BY v.visit_date DESC, v.planned_start NULLS FIRST`,
      { emp: employeeId, ym: `${ym}%` },
    )
    .then((rows) => rows.map((v) => withVisitState(v)));

/**
 * ไบนารีรูปเซลฟี่ของกะ — ดึงเฉพาะตอนหน้าเว็บขอรูปจริง
 *
 * caseId = บังคับว่ากะต้องอยู่ในเคสนั้นจริง (เส้นของ admin ที่ path เป็น /cases/:id/visits/:visitId)
 * ไม่ส่งมา = ผู้เรียกตรวจสิทธิ์เองมาแล้ว (ฝั่งพนักงานภาคสนามเทียบ assigned_to ก่อนเรียก)
 * ต้องกันที่นี่ด้วย ไม่ใช่เชื่อว่า path ถูกเสมอ — เส้นพี่น้องกัน (/adjust) เทียบ case_id อยู่แล้ว
 * ปล่อยให้ต่างกันไว้ วันหนึ่งจะมีคนอ่านเส้นนี้แล้วเข้าใจว่า :id ถูกใช้กรองด้วย ซึ่งไม่จริง
 */
export const findVisitPhoto = (visitId, caseId = null) =>
  sql.one(
    `SELECT check_in_photo_data AS data, check_in_photo_mime AS mime
     FROM case_visits
     WHERE visit_id = :id AND check_in_photo_data IS NOT NULL
       AND (:case_id::text IS NULL OR case_id = :case_id)`,
    { id: visitId, case_id: caseId },
  );

/**
 * เช็คอินกะ + ดันเคสเป็น in_progress ถ้าเป็นการเริ่มกะแรก — คืน null ถ้าเช็คอินไปแล้ว (กันซ้ำ/แข่งกด)
 * เวลาใช้ now() ของ DB เท่านั้น ไม่รับจาก client (กันปลอมเวลา)
 */
export function checkInVisit(
  visitId,
  { employee_id, lat, lng, accuracy, distance, flagged, note = null, photo, late_minutes, off_schedule },
) {
  return transaction(async (tx) => {
    // Same lock order as close/cancel: case first, then visit. Otherwise a
    // check-in could hold the visit while close holds the case (deadlock).
    const visit = await tx.one('SELECT case_id FROM case_visits WHERE visit_id = :id', { id: visitId });
    if (!visit) return false;
    await caseForTransition(tx, visit.case_id, ACTIVE_CASE_STATES);
    const updated = await tx.run(
      `UPDATE case_visits
       SET check_in_at = now(), checked_in_by = :emp,
           check_in_lat = :lat, check_in_lng = :lng, check_in_accuracy_m = :acc,
           check_in_distance_m = :dist, location_flagged = :flag, location_note = :note,
           check_in_late_minutes = :late, off_schedule = :off,
           check_in_photo_data = :pdata, check_in_photo_mime = :pmime, check_in_photo_size = :psize,
           updated_at = ${NOW}
       WHERE visit_id = :id AND check_in_at IS NULL AND status <> 'cancelled'`,
      {
        id: visitId, emp: employee_id, lat, lng, acc: accuracy,
        dist: distance, flag: flagged, note,
        late: late_minutes ?? null, off: off_schedule ?? false,
        pdata: photo?.data ?? null, pmime: photo?.mime ?? null, psize: photo?.size ?? null,
      },
    );
    if (updated === 0) return false; // เช็คอินไปแล้ว หรือกะถูกยกเลิกระหว่างนั้น

    // เช็คอินขณะเคสยัง 'assigned' = เริ่มให้บริการ (mirror start(): เติม start_date ถ้ายังว่าง)
    // เงื่อนไข status='assigned' รับประกันว่า cases.assigned_to ไม่เป็น null อยู่แล้ว (ตาม CHECK) จึงเข้า in_progress ได้ไม่ชน constraint
    const started = await tx.run(
      `UPDATE cases
       SET status = 'in_progress',
           start_date = COALESCE(start_date, to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD')),
           updated_at = ${NOW}
       WHERE case_id = (SELECT case_id FROM case_visits WHERE visit_id = :id) AND status = 'assigned'`,
      { id: visitId },
    );

    // เคสเข้าสถานะ "กำลังให้บริการ" โดยไม่มีใครกดปุ่ม — ต้องมีบรรทัดในประวัติเหมือนกัน
    // ไม่งั้นสถานะเปลี่ยนเองแล้วไล่ไม่ได้ว่าเปลี่ยนตอนไหน เพราะอะไร
    if (started > 0) {
      const row = await tx.one('SELECT case_id FROM case_visits WHERE visit_id = :id', { id: visitId });
      await logEvent(tx, row.case_id, 'started', 'เริ่มให้บริการ (จากการเช็คอินกะแรก)', {
        employee_id,
        name: await staffName(tx, employee_id),
      });
    }
    return true;
  }).then((ok) => (ok ? findVisit(visitId) : null));
}

/**
 * หัวหน้าพาร์ทเนอร์ลงเวลาไปจริงของกะ (ผู้ใช้ขอ 27 พ.ย. 2569) — แทนเช็คอิน/เช็คเอาท์ของพนักงานพาร์ทเนอร์ที่ไม่ได้เข้าระบบแล้ว
 * เขียนช่องเดียวกับเช็คอิน+เช็คเอาท์ (check_in_at/check_out_at/checked_in_by = คนที่ถูกเลือกให้ไป · status = done)
 * ยอดจ่ายพาร์ทเนอร์ · หน้าตรวจเวลา · ต้นทุนตาม BU อ่านช่องเหล่านี้อยู่แล้วจึงนับให้เองโดยไม่ต้องแก้
 * ไม่มีพิกัด/รูป = ไม่ขึ้นธงนอกพื้นที่ (ไม่มีอะไรให้ตรวจ) · สาย/นอกวันนัดคิดจากเวลาที่ลง (กติกาเดียวกับ adjustVisit)
 * WHERE check_in_at IS NULL กันลงซ้ำ/แข่งกัน · คืน null ถ้ากะถูกลงไปแล้วหรือถูกยกเลิกระหว่างนั้น
 */
export function recordPartnerVisit(visitId, { checkIn, checkOut }, actor) {
  return transaction(async (tx) => {
    const visit = await tx.one('SELECT case_id, visit_date FROM case_visits WHERE visit_id = :id', { id: visitId });
    if (!visit) return null;
    await caseForTransition(tx, visit.case_id, ACTIVE_CASE_STATES);
    const day = `to_char(:cin::timestamptz AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD')`;
    const updated = await tx.run(
      `UPDATE case_visits
       SET check_in_at = :cin::timestamptz, check_out_at = :cout::timestamptz, checked_in_by = assigned_to,
           status = 'done', location_flagged = FALSE, location_note = NULL,
           check_in_late_minutes = CASE WHEN planned_start IS NOT NULL AND ${day} = visit_date
             THEN GREATEST(0, floor(extract(epoch FROM (:cin::timestamptz
                   - ((visit_date || ' ' || planned_start)::timestamp AT TIME ZONE 'Asia/Bangkok'))) / 60))::int
             ELSE NULL END,
           off_schedule = (${day} <> visit_date),
           updated_at = ${NOW}
       WHERE visit_id = :id AND check_in_at IS NULL AND status <> 'cancelled' AND assigned_to IS NOT NULL`,
      { id: visitId, cin: checkIn, cout: checkOut },
    );
    if (updated === 0) return null;
    // เหมือนเช็คอินกะแรก: เคสที่ยัง 'assigned' = เริ่มให้บริการแล้ว
    const started = await tx.run(
      `UPDATE cases
       SET status = 'in_progress',
           start_date = COALESCE(start_date, :d), updated_at = ${NOW}
       WHERE case_id = :cid AND status = 'assigned'`,
      { cid: visit.case_id, d: visit.visit_date },
    );
    if (started > 0) await logEvent(tx, visit.case_id, 'started', 'เริ่มให้บริการ (จากรายงานกะแรกของพาร์ทเนอร์)', actor);
    const t = (iso) => new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' });
    await logEvent(tx, visit.case_id, 'visit_adjusted',
      `หัวหน้าพาร์ทเนอร์ลงเวลาไปจริง กะวันที่ ${visit.visit_date} — ${t(checkIn)}–${t(checkOut)} น.`, actor);
    return visit;
  }).then((v) => (v ? findVisit(visitId) : null));
}

/** ถอนเวลาที่ recordPartnerVisit เพิ่งลง — ใช้เมื่อบันทึกรายงานต่อไม่สำเร็จ (กะจะได้ไม่นับเงินโดยไม่มีรายงาน) */
export function undoPartnerVisit(visitId, checkIn) {
  return sql.run(
    `UPDATE case_visits
     SET check_in_at = NULL, check_out_at = NULL, checked_in_by = NULL, status = 'scheduled',
         check_in_late_minutes = NULL, off_schedule = FALSE, updated_at = ${NOW}
     WHERE visit_id = :id AND check_in_at = :cin::timestamptz`,
    { id: visitId, cin: checkIn },
  );
}

/** เช็คเอาท์กะ — route เช็คเงื่อนไขก่อนแล้ว, WHERE กันแข่งกดอีกชั้น; คืน null ถ้าไม่เข้าเงื่อนไข */
export const checkOutVisit = (visitId, { lat, lng, accuracy = null, distance = null, flagged = false, note = null }) =>
  sql
    .run(
      `UPDATE case_visits
       SET check_out_at = now(), check_out_lat = :lat, check_out_lng = :lng,
           check_out_accuracy_m = :acc, check_out_distance_m = :dist,
           -- ธงเดียวรวมเข้า+ออก: ออกนอกพื้นที่ก็ขึ้นธง แต่ออกในพื้นที่ไม่ล้างธงที่ขึ้นตอนเข้า
           location_flagged = location_flagged OR :flag,
           location_note = CASE WHEN :note::text IS NULL THEN location_note
                                ELSE concat_ws(' · ', location_note, :note::text) END,
           -- กะที่ admin ยกเลิกระหว่างที่พนักงานอยู่หน้างาน ยังบันทึกเวลาออกได้ แต่ห้ามพลิกกลับเป็น done
           -- ไม่งั้นกะที่ยกเลิกแล้วจะกลับมานับชั่วโมงและสัดส่วนค่าจ้างเงียบๆ
           status = CASE WHEN status = 'cancelled' THEN status ELSE 'done' END,
           updated_at = ${NOW}
       WHERE visit_id = :id AND check_in_at IS NOT NULL AND check_out_at IS NULL
         /* เวลาออกต้องมาหลังเวลาเข้าเสมอ — ไม่งั้นได้นาทีติดลบ ซึ่งไหลเข้าสรุปค่าตอบแทน
            (SUM(check_out_at - check_in_at) ทั้งเดือนรวมเป็นก้อนเดียว กะเดียวลบ 60 นาที
             ก็หักชั่วโมงของทั้งเดือนไปเงียบ ๆ)
            เส้น /adjust ของหลังบ้านกันไว้แล้ว และเช็คอินล่วงหน้าก็กันแล้ว ตอนนี้จึงยังเกิดไม่ได้
            แต่ที่นี่ไม่เคยมีด่าน — เขียน check_in_at ผิดจากทางไหนก็ตามในอนาคต
            (นำเข้าข้อมูล · แก้ฐานมือ · เครื่องเวลาเพี้ยน) นาทีจะติดลบทันทีโดยไม่มีอะไรฟ้อง (ตรวจรอบ 16) */
         AND check_in_at < now()`,
      { id: visitId, lat, lng, acc: accuracy, dist: distance, flag: flagged, note },
    )
    .then((n) => (n > 0 ? findVisit(visitId) : null));

// ---------- การมาทำงาน (ฝั่ง admin) ----------
// SELECT สำหรับ admin — เห็นชื่อพนักงานที่เช็คอินจริง + ข้อมูลเคส (ตรงนี้เห็น fee ได้ แต่เราไม่ดึงมาเพราะไม่ใช้)
const ADMIN_VISIT = `
  SELECT v.visit_id, v.case_id, v.visit_date, v.status AS visit_status,
         v.assigned_to, v.checked_in_by, v.planned_start, v.planned_end,
         v.check_in_at, v.check_out_at, v.check_in_lat, v.check_in_lng,
         v.check_in_distance_m, v.check_in_accuracy_m, v.location_flagged, v.location_note,
         v.check_out_distance_m, v.check_out_accuracy_m, v.adjusted_by,
         v.check_in_late_minutes, v.off_schedule,
         (v.check_in_photo_data IS NOT NULL) AS has_photo,
         -- รหัสของคนที่ employee_name อ้างถึง — ลำดับ COALESCE ต้องตรงกับบรรทัดล่างเป๊ะ
         -- ไม่งั้นหน้าเว็บจะกรองด้วยรหัสของคนหนึ่งแต่เห็นชื่ออีกคน
         COALESCE(v.checked_in_by, v.assigned_to) AS employee_id,
         COALESCE(ci.first_name || ' ' || ci.last_name, ae.first_name || ' ' || ae.last_name) AS employee_name,
         c.client_name, c.case_type, c.geo_lat AS case_geo_lat, c.geo_lng AS case_geo_lng
  FROM case_visits v
  LEFT JOIN employees ci ON ci.employee_id = v.checked_in_by
  LEFT JOIN employees ae ON ae.employee_id = v.assigned_to
  JOIN cases c ON c.case_id = v.case_id
`;

/** รายการเช็คอินทั้งหมด (admin) — กรองตามเดือน (โซนไทย) และ/หรือพนักงาน */
export function attendanceList({ month, employee_id }) {
  const where = ['v.check_in_at IS NOT NULL'];
  const params = {};
  if (month) {
    /* ช่วงเวลา [ต้นเดือน, ต้นเดือนถัดไป) ตามเวลาไทย แทน to_char(check_in_at …) = 'YYYY-MM' (ปรับความเร็ว 13 พ.ย. 2569)
       ห่อคอลัมน์ด้วยฟังก์ชันแล้วใช้ดัชนีไม่ได้ = สแกนกะที่เคยเช็คอินทั้งหมดทุกครั้งที่เปิดหน้า · ผลเท่าเดิมทุกแถว
       (เดือนไทยเริ่ม 00:00 น. เวลาไทย = 17:00 UTC ของวันก่อน — AT TIME ZONE แปลงให้) ดัชนี: idx_case_visits_checkin_at */
    where.push(`v.check_in_at >= (:month || '-01')::timestamp AT TIME ZONE 'Asia/Bangkok'`);
    where.push(`v.check_in_at < ((:month || '-01')::timestamp + interval '1 month') AT TIME ZONE 'Asia/Bangkok'`);
    params.month = month;
  }
  if (employee_id) {
    where.push('v.checked_in_by = :emp');
    params.emp = employee_id;
  }
  return sql
    .all(`${ADMIN_VISIT} WHERE ${where.join(' AND ')} ORDER BY v.check_in_at DESC`, params)
    .then((rows) => rows.map((v) => withVisitState(v)));
}

/**
 * รายการที่ต้องตรวจ (admin) — ขาดงาน (เลยวันไม่เช็คอิน) · ค้างเช็คเอาท์ (stale) · นอกพื้นที่ (flagged)
 * ไม่รวมกะที่กำลังทำงานปกติ (working) เว้นแต่ถูก flag
 */
/**
 * สายเกินกี่นาทีถึงเรียกว่าต้องให้ผู้จัดการดู
 * 30 นาที — ต่ำกว่านี้มักเป็นรถติด/หาบ้านไม่เจอ ซึ่งเกิดเป็นปกติและไม่ต้องทำอะไรต่อ
 * เกินครึ่งชั่วโมงคือเริ่มกระทบงานจริง (ญาติรอ, กะถัดไปเลื่อน)
 */
export const LATE_THRESHOLD_MINUTES = 30;

/**
 * ย้อนหลังได้ไกลสุดกี่วันในรายการต้องตรวจ
 *
 * เดิมกวาดทั้งตารางทุกครั้งที่เปิดหน้า และรายการโตขึ้นเรื่อยๆ ไม่มีเพดาน — ของค้างจากปีที่แล้ว
 * ที่ไม่มีใครตามแล้วจะดันของใหม่ตกหน้าจอ และตัวเลขบนแท็บก็สูงจนเลิกมีความหมาย
 * ใช้หลักเดียวกับอีเมลสรุปที่จำกัดขาดงานไว้ 14 วัน แต่กว้างกว่าเพราะหน้านี้ใช้ตามงานย้อนหลังจริง
 * ประวัติทั้งหมดยังดูได้ที่แท็บ "ประวัติเช็คอิน" ซึ่งเลือกเดือนได้อยู่แล้ว
 */
const EXCEPTION_LOOKBACK_DAYS = 180;

export function attendanceExceptions() {
  const now = new Date();
  const today = isoDateTH(now);
  const since = isoDateTH(new Date(now.getTime() - EXCEPTION_LOOKBACK_DAYS * 86_400_000));
  return sql
    .all(
      `${ADMIN_VISIT}
       WHERE v.status <> 'cancelled'
         AND v.visit_date >= :since
         AND (
           v.location_flagged = TRUE
           OR v.off_schedule = TRUE
           OR v.check_in_late_minutes > :late
           OR (v.check_in_at IS NOT NULL AND v.check_out_at IS NULL)
           OR (v.check_in_at IS NULL AND v.visit_date < :today)
         )
       ORDER BY v.visit_date DESC, v.check_in_at DESC`,
      { today, since, late: LATE_THRESHOLD_MINUTES },
    )
    .then((rows) =>
      rows
        .map((v) => withVisitState(v))
        .filter(
          (v) =>
            v.state === 'missed' ||
            v.state === 'stale' ||
            v.location_flagged ||
            v.off_schedule ||
            v.check_in_late_minutes > LATE_THRESHOLD_MINUTES,
        ),
    );
}

/**
 * ของค้างของหน้าเคส — ตัวเลขสำหรับกระดิ่งแจ้งเตือน (ดู notify/alerts.js)
 *
 * ทั้งสี่ตัวคือ "งานที่ค้างอยู่แบบเงียบๆ" — ไม่มีอะไรบนหน้าจอฟ้องจนกว่าจะมีคนเปิดไปดูเอง
 * และทุกตัวมีตัวกรองบนหน้าเคสรออยู่แล้ว กระดิ่งจึงลิงก์ไปถึงของจริงได้ทันที
 *
 * นับด้วย COUNT ไม่ดึงแถว — กระดิ่งถามทุกครั้งที่เปิดหน้า ไม่ใช่ตอนกดเข้าไปดู
 */
export async function alertCounts() {
  await ensureAddonLink();
  const today = isoDateTH(new Date());

  const row = await sql.one(
    `SELECT
       /* รับงานมาแล้วยังไม่มีใครทำ — ยิ่งค้างนาน ยิ่งหาคนว่างยาก */
       /* แพ็กกายภาพเสริมนับเป็นงานของตัวเอง (รวมที่เก็บเงินในใบ Homecare) — กติกาเดียวกับคิวงานใน list() */
       (SELECT COUNT(*) FROM cases c WHERE c.status = 'unassigned' AND NOT ${PARTNER_SENT_SQL}) AS unassigned,

       /* สามตัวนี้ใช้ก้อนเกณฑ์เดียวกับตัวกรองใน list() (ดูหัวไฟล์ส่วน "ของค้าง")
          คำอธิบายของแต่ละเกณฑ์อยู่ที่ก้อนนั้น ไม่เขียนซ้ำที่นี่ */
       (SELECT COUNT(*) FROM cases c WHERE ${OVERDUE_CLOSE_SQL})     AS overdue_close,
       (SELECT COUNT(*) FROM cases c WHERE ${PACK_DONE_SQL})         AS pack_done,
       (SELECT COUNT(*) FROM cases c WHERE ${NO_STAFF_PAY_SQL})      AS no_staff_pay,
       (SELECT COUNT(*) FROM cases c WHERE ${CLOSED_NO_INVOICE_SQL}) AS closed_no_invoice,
       (SELECT COUNT(*) FROM cases c WHERE ${ENDING_SOON_SQL})      AS ending_soon`,
    { today, soon: soonTH() },
  );

  return {
    unassigned: Number(row.unassigned),
    overdue_close: Number(row.overdue_close),
    pack_done: Number(row.pack_done),
    no_staff_pay: Number(row.no_staff_pay),
    closed_no_invoice: Number(row.closed_no_invoice),
    ending_soon: Number(row.ending_soon),
  };
}

// ---------- อนุมัติค่าจ้างรายกะ ----------

/**
 * กะที่ทำงานจบแล้วแต่ยังไม่ได้อนุมัติ — คิวที่ผู้จัดการต้องไล่ดูก่อนเงินเข้าพนักงาน
 *
 * ไม่ส่งยอดเงินรายกะ — ค่าจ้างเป็นก้อนเดียวต่อเคส (ดู releasePay) กะบอกแค่ใครทำงานกี่ชั่วโมง
 * ส่งธงที่ทำให้กะนั้นน่าสงสัยไปด้วย (นอกพื้นที่ / นอกวันนัด / สาย / ทำงาน 0 นาที) — เรียงของที่ต้องดูก่อนขึ้นบน
 */
export function pendingApprovals({ month, employee_id } = {}) {
  const where = [`${DONE}`, NOT_CANCELLED, `v.pay_status = 'pending'`];
  const params = {};
  if (month) {
    where.push(`to_char(v.check_in_at AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM') = :month`);
    params.month = month;
  }
  if (employee_id) {
    where.push('v.checked_in_by = :emp');
    params.emp = employee_id;
  }

  return sql
    .all(
      `SELECT v.visit_id, v.case_id, v.visit_date, v.planned_start, v.planned_end,
              v.check_in_at, v.check_out_at, v.check_in_distance_m,
              v.location_flagged, v.location_note, v.off_schedule, v.check_in_late_minutes,
              v.status AS visit_status,
              ROUND(EXTRACT(EPOCH FROM (v.check_out_at - v.check_in_at)) / 60) AS worked_minutes,
              c.client_name, c.status AS case_status,
              v.checked_in_by AS employee_id,
              ${WORKER_NAME} AS employee_name
       FROM case_visits v
       JOIN cases c     ON c.case_id     = v.case_id
       LEFT JOIN employees e ON e.employee_id = v.checked_in_by
       WHERE ${where.join(' AND ')}
       ORDER BY v.visit_date DESC, v.check_in_at DESC`,
      params,
    )
    .then((rows) =>
      rows.map((r) => ({
        ...r,
        worked_minutes: r.worked_minutes == null ? null : Number(r.worked_minutes),
      })),
    );
}

/**
 * อนุมัติ/ไม่อนุมัติค่าจ้างของกะ (ทีละหลายกะได้) — คืนจำนวนที่เปลี่ยนจริง
 *
 * แตะเฉพาะกะที่ "ทำจบแล้วและยังรออยู่" เท่านั้น — กะที่ตัดสินไปแล้วต้องไม่ถูกทับด้วยการกดซ้ำ
 * หรือด้วยการกด "อนุมัติทั้งหมด" จากอีกหน้าที่เห็นข้อมูลเก่า
 * ลงประวัติของเคสด้วย เพราะเป็นการตัดสินใจเรื่องเงินที่ต้องไล่ย้อนได้ว่าใครเป็นคนกด
 */
export async function decideVisitPay(visitIds, { approve, reason }, actor) {
  if (visitIds.length === 0) return { changed: 0 };

  const { slots, params } = listSlots(visitIds, {
    status: approve ? 'approved' : 'rejected',
    note: approve ? null : reason ?? null,
    by: actor?.employee_id ?? null,
    by_name: actor?.name ?? null,
  });

  return transaction(async (tx) => {
    const rows = await tx.all(
      `UPDATE case_visits v
       SET pay_status = :status,
           pay_note = :note,
           approved_at = ${NOW},
           approved_by = :by,
           approved_by_name = :by_name,
           updated_at = ${NOW}
       WHERE v.visit_id IN (${slots})
         AND v.check_out_at IS NOT NULL
         AND v.pay_status = 'pending'
         AND ${NOT_CANCELLED} -- กะที่ยกเลิกไม่อยู่ในคิวอนุมัติ ส่งรหัสตรงๆ มาก็ต้องไม่ถูกอนุมัติ
       RETURNING v.case_id, v.visit_date`,
      params,
    );

    // รวมเป็นบรรทัดเดียวต่อเคส — อนุมัติทีละ 30 กะแล้วได้ประวัติ 30 บรรทัดคือไล่อ่านไม่ไหว
    const byCase = new Map();
    for (const r of rows) byCase.set(r.case_id, (byCase.get(r.case_id) ?? 0) + 1);

    for (const [caseId, n] of byCase) {
      await logEvent(
        tx,
        caseId,
        approve ? 'pay_approved' : 'pay_rejected',
        approve
          ? `อนุมัติค่าจ้าง ${n} กะ`
          : `ไม่อนุมัติค่าจ้าง ${n} กะ${reason ? ` — ${reason}` : ''}`,
        actor,
      );
    }

    return { changed: rows.length };
  });
}

/**
 * กะของเคสหนึ่งที่ยังรออนุมัติ — ใช้ตอนกด "อนุมัติทั้งเคส" จากหน้าจัดการเคส
 * ตัดกะที่ยกเลิกออกเหมือนคิวรวม (pendingApprovals) — กะที่ยกเลิกไม่ใช่งานที่นับ
 * ถ้าอนุมัติติดไปด้วย หน้าคิวกับหน้าเคสจะบอกจำนวนกะที่อนุมัติไม่ตรงกัน
 */
export function pendingVisitIds(caseId) {
  return sql
    .all(
      `SELECT v.visit_id FROM case_visits v
       WHERE v.case_id = :id AND v.check_out_at IS NOT NULL AND v.pay_status = 'pending'
         AND ${NOT_CANCELLED}`,
      { id: caseId },
    )
    .then((rows) => rows.map((r) => r.visit_id));
}

/** สิ่งที่ admin แก้ในกะ เขียนเป็นข้อความสั้นๆ ลงประวัติ — ไล่ย้อนได้ว่าตัวเลขถูกแตะตรงไหน */
const ADJUST_LABELS = {
  check_in_at: 'เวลาเข้า',
  check_out_at: 'เวลาออก',
  status: 'สถานะกะ',
  location_flagged: 'ธงนอกพื้นที่',
};

/* ค่าเดิม → ค่าใหม่ของแต่ละช่องที่แก้ (เวลาเป็นวันที่+เวลาไทย) — ประวัติต้องตอบได้ว่าแก้จากอะไรเป็นอะไร
   ไม่ใช่แค่ "แก้เวลาเข้า" เพราะเวลาเข้า–ออกคือฐานของชั่วโมงทำงานและค่าจ้าง (ตรวจรอบ 6 พ.ย. 2569) */
const thStamp = (t) =>
  t ? new Date(new Date(t).getTime() + 7 * 3.6e6).toISOString().slice(0, 16).replace('T', ' ') : '—';
function adjustChanges(before, input) {
  const show = (col, v) =>
    col === 'check_in_at' || col === 'check_out_at' ? thStamp(v)
      : col === 'status' ? (VISIT_STATUS_TH[v] ?? v ?? '—')
        : v ? 'มี' : 'ไม่มี';
  return ['check_in_at', 'check_out_at', 'status', 'location_flagged']
    .filter((col) => col in input)
    .map((col) => `${ADJUST_LABELS[col]} ${show(col, before[col])} → ${show(col, input[col])}`)
    .join(', ');
}

/**
 * admin แก้กะที่เช็คอินผิดพลาด — ปิดกะค้าง / แก้เวลา / เคลียร์ธง / เปลี่ยนสถานะ
 * เก็บ adjusted_by ไว้เสมอ ให้รู้ว่าใครแก้ และลงประวัติของเคสด้วย (การแก้เวลาเข้า–ออกกระทบค่าจ้าง)
 */
export async function adjustVisit(caseId, visitId, input, admin) {
  const adminId = typeof admin === 'string' ? admin : admin?.employee_id ?? null;
  const sets = ['adjusted_by = :admin', `updated_at = ${NOW}`];
  const values = { case_id: caseId, visit_id: visitId, admin: adminId };
  const touched = [];

  for (const col of ['check_in_at', 'check_out_at', 'status', 'location_flagged']) {
    if (col in input) {
      sets.push(`${col} = :${col}`);
      values[col] = input[col] ?? null;
      touched.push(ADJUST_LABELS[col]);
    }
  }

  /* ลงเวลาเข้าให้กะที่ไม่เคยเช็คอิน (พนักงานไปทำงานจริงแต่ลืมกดเช็คอิน) ต้องลง "คนที่ทำ" ให้ด้วย
     สรุปค่าตอบแทนทั้งระบบนับจาก checked_in_by (ดู WORKED_SHIFT ที่ JOIN employees ด้วยคอลัมน์นี้)
     ถ้าลงแต่เวลา กะจะขึ้นว่าเสร็จแล้วบนหน้าจอ แต่หายไปจากค่าจ้างเงียบๆ — พนักงานทำงานฟรี

     COALESCE จึงไม่ทับของเดิม: กะที่พนักงานเช็คอินเองแล้วผู้จัดการมาแก้เวลาทีหลัง
     ต้องยังเป็นชื่อคนที่ไปจริง ไม่ใช่ถูกเปลี่ยนเป็นคนที่ถูกจัดให้ในภายหลัง
     ส่วนล้างเวลาเข้าทิ้ง = กะนั้นไม่มีใครไป ชื่อคนเช็คอินต้องหายตามไปด้วย ไม่งั้นค้างเป็นข้อมูลผี */
  if ('check_in_at' in input) {
    sets.push(
      input.check_in_at == null
        ? 'checked_in_by = NULL'
        : 'checked_in_by = COALESCE(checked_in_by, assigned_to)',
    );
    /* แก้เวลาเข้า = คิด "สายกี่นาที / นอกวันนัด" ใหม่จากเวลาที่บันทึก (กติกาเดียวกับตอนเช็คอิน · my/routes.js)
       เดิมค่าเก่าค้างอยู่ — กะที่ผู้จัดการบันทึกเวลาจริงแล้ว (มาตรงเวลาแต่กดช้า) ยังขึ้น "มาสาย" ในรายการต้องตรวจตลอด
       สายเทียบได้เฉพาะกะที่ระบุเวลานัดและเวลาเข้าอยู่ในวันนัด · ล้างเวลาเข้า = ล้างทั้งสองค่า */
    if (input.check_in_at == null) {
      sets.push('check_in_late_minutes = NULL', 'off_schedule = FALSE');
    } else {
      const day = `to_char(:check_in_at::timestamptz AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD')`;
      sets.push(
        `check_in_late_minutes = CASE WHEN planned_start IS NOT NULL AND ${day} = visit_date
           THEN GREATEST(0, floor(extract(epoch FROM (:check_in_at::timestamptz
                 - ((visit_date || ' ' || planned_start)::timestamp AT TIME ZONE 'Asia/Bangkok'))) / 60))::int
           ELSE NULL END`,
        `off_schedule = (${day} <> visit_date)`,
      );
    }
  }

  /* ช่องที่เป็น "ฐานของค่าจ้าง" — เวลาเข้า/ออกและสถานะกะ คือสิ่งที่คิวอนุมัติเอาไปตัดสิน
     ส่วนธงนอกพื้นที่เป็นเรื่องของการตรวจสอบ ไม่กระทบยอดเงิน จึงแก้ได้เสมอ */
  const touchesPayBasis = ['check_in_at', 'check_out_at', 'status'].some((col) => col in input);

  const outcome = await transaction(async (tx) => {
    /* ล็อกกะไว้ก่อนอ่านสถานะค่าจ้าง — ไม่งั้นการอนุมัติที่กำลังวิ่งอยู่คนละคำขออาจแทรกกลาง
       ระหว่าง "อ่านว่ายังไม่อนุมัติ" กับ "เขียนทับเวลา" แล้วกลายเป็นอนุมัติยอดที่ไม่มีใครเคยเห็น */
    const before = await tx.one(
      `SELECT v.pay_status, v.check_in_at, v.check_out_at, v.status,
              (SELECT COALESCE(SUM(p.amount), 0) FROM case_payouts p WHERE p.case_id = v.case_id) AS released
       FROM case_visits v
       WHERE v.visit_id = :visit_id AND v.case_id = :case_id
       FOR UPDATE OF v`,
      { visit_id: visitId, case_id: caseId },
    );
    if (!before) return { reason: 'not_found' };

    /* เงินออกไปแล้วห้ามขยับฐานที่ใช้คิดเงิน — ยอดที่ปล่อยไปถูกตรึงไว้ก็จริง แต่ตัวเลขชั่วโมง/กะ
       ที่เป็น "ที่มาของยอด" ต้องยังตรงกับของจริง ไม่งั้นสลิปที่จ่ายไปแล้วอธิบายตัวเองไม่ได้อีก
       (ถ้าลงเวลาผิดจริงและต้องแก้ ให้ถอนงวดที่ปล่อยคืนก่อน แล้วค่อยแก้เวลา) */
    if (touchesPayBasis && Number(before.released) > 0) {
      return { reason: 'pay_released', released: Number(before.released) };
    }

    /* อนุมัติไปแล้วแต่ยังไม่ปล่อยเงิน — แก้ได้ แต่การอนุมัติเดิมใช้ไม่ได้แล้ว
       เพราะมันคือการอนุมัติ "ตัวเลขชุดก่อนแก้" ดึงกลับเป็นรออนุมัติให้คนตรวจเห็นอีกรอบ
       (ปล่อยให้ค้างเป็น approved คือการอนุมัติย้อนหลังให้ตัวเองโดยไม่มีใครรู้) */
    const reopenApproval = touchesPayBasis && before.pay_status === 'approved';
    if (reopenApproval) sets.push(`pay_status = 'pending'`);

    await tx.run(
      `UPDATE case_visits SET ${sets.join(', ')} WHERE visit_id = :visit_id AND case_id = :case_id`,
      values,
    );

    const visit = await tx.one(
      'SELECT visit_date FROM case_visits WHERE visit_id = :id AND case_id = :case_id',
      { id: visitId, case_id: caseId },
    );
    if (visit) {
      await logEvent(
        tx,
        caseId,
        'visit_adjusted',
        `แก้กะวันที่ ${visit.visit_date}${touched.length ? ` — ${adjustChanges(before, input)}` : ''}` +
          (input.reason ? ` · เหตุผล: ${input.reason}` : '') +
          (reopenApproval ? ' (ดึงกลับเป็นรออนุมัติค่าจ้าง)' : ''),
        typeof admin === 'string' ? { employee_id: adminId, name: await staffName(tx, adminId) } : admin,
      );
    }
    return { reopened: reopenApproval };
  });

  if (outcome?.reason) return outcome;
  return { ...(await findVisit(visitId)), reopened_approval: outcome.reopened };
}

/**
 * กะที่ทำจบแล้ว (เช็คอินและเช็คเอาท์ครบ) ในเดือนที่ขอ — ฐานของทั้งชั่วโมงและค่าจ้าง
 * รวม join ชื่อบริการ (f/g/pp) ไว้ด้วย เพราะ WHERE อยู่ในก้อนนี้แล้ว ผู้เรียกจึงต่อ JOIN เพิ่มทีหลังไม่ได้
 */
const WORKED_SHIFT = `
  FROM case_visits v
  JOIN cases c     ON c.case_id     = v.case_id
  LEFT JOIN employees e ON e.employee_id = v.checked_in_by
  LEFT JOIN pkg_service_formats f ON f.format_id = c.pkg_format_id
  LEFT JOIN pkg_grades g          ON g.grade_id  = c.pkg_grade_id
  LEFT JOIN physio_packages pp    ON pp.physio_package_id = c.physio_package_id
  WHERE v.check_in_at IS NOT NULL
    AND ${NOT_CANCELLED}
    AND to_char(v.check_in_at AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM') = :month
`;

/**
 * ชื่อพนักงานที่เช็คอิน — LEFT JOIN เพราะ checked_in_by เป็น ON DELETE SET NULL
 * ลบพนักงานถาวรแล้วกะที่เขาทำไปจริงต้องไม่หายจากรายงาน (INNER JOIN เดิมทำให้ยอดเดือนที่ปิดไปแล้วเปลี่ยนย้อนหลัง)
 */
export const WORKER_NAME = `COALESCE(e.first_name || ' ' || e.last_name, '(พนักงานที่ถูกลบแล้ว)')`;

/** กะที่ทำจบแล้ว = ฐานของชั่วโมง · กะที่อนุมัติแล้ว = ฐานของสัดส่วนตอนแบ่งค่าจ้าง */
const DONE = `v.check_out_at IS NOT NULL`;
const PAYABLE = `${DONE} AND v.pay_status = 'approved'`;
const AWAITING = `${DONE} AND v.pay_status = 'pending'`;

/**
 * ยอดที่ปล่อยแล้วก้อนนี้ เงินออกไปจริงหรือยัง = อยู่ในรอบจ่าย "ที่ปิดจ่ายแล้ว" หรือเปล่า
 *
 * ต้องไล่ถึง payroll_runs.status ไม่ใช่ดูแค่ว่ามีแถวใน payroll_payout_lines ไหม — แถวนั้นเกิดตั้งแต่
 * ตอนเปิดรอบซึ่งยังเป็นร่าง ยังปรับรายชื่อ/ยกเลิกทั้งรอบได้อยู่ ถ้านับเป็นจ่ายแล้วตั้งแต่ตรงนั้น
 * หน้าของพนักงานจะขึ้นว่า "โอนแล้ว" ทันทีที่ผู้จัดการกดเปิดรอบ ทั้งที่ยังไม่มีเงินออกจากบริษัท
 */
const PAYOUT_SETTLED = `EXISTS (
  SELECT 1 FROM payroll_payout_lines pl
  JOIN payroll_items pi ON pi.item_id = pl.item_id
  JOIN payroll_runs  pr ON pr.run_id  = pi.run_id
  WHERE pl.payout_id = p.payout_id AND pr.status = 'paid'
)`;

/**
 * สรุปค่าตอบแทนรายเดือนต่อพนักงาน
 *
 * สองฐานคนละก้อน รวมกันตอนท้าย เพราะมันตอบคนละคำถาม:
 *   ชั่วโมง/กะ = case_visits ของเดือนที่ "เช็คอิน" (ไปทำงานวันไหนบ้าง กี่ชั่วโมง)
 *   เงิน       = case_payouts ของเดือนที่ "ปล่อยค่าจ้าง" (ได้เงินเท่าไหร่)
 *
 * เดิมสองอย่างนี้มาจาก query เดียวกันเพราะเงินผูกกับกะ (เกลี่ย staff_pay หารจำนวนกะ)
 * พอค่าจ้างเป็นก้อนเดียวต่อเคส มันไม่ผูกกันอีกแล้ว — เคสที่ทำข้ามเดือนแล้วปล่อยเงินเดือนถัดไป
 * จะมีชั่วโมงอยู่เดือนหนึ่งและเงินอยู่อีกเดือนหนึ่ง ซึ่งตรงกับความจริงมากกว่าการยัดให้อยู่เดือนเดียวกัน
 *
 * employeeId = ดูของคนเดียว (ฝั่งพนักงานภาคสนามที่เห็นได้เฉพาะของตัวเอง) — ไม่ส่ง = ทุกคน (admin)
 */
export async function attendanceReport(month, employeeId = null) {
  // ใส่เงื่อนไข (และพารามิเตอร์) เฉพาะตอนใช้จริง — ตัวแปลง :name ไล่หาชื่อจาก SQL ที่มีอยู่จริงเท่านั้น
  const shiftParams = { month };
  const payParams = { month };
  if (employeeId) {
    shiftParams.emp = employeeId;
    payParams.emp = employeeId;
  }

  const [shiftRows, payRows] = await Promise.all([
    sql.all(
      `SELECT v.checked_in_by AS employee_id,
              ${WORKER_NAME} AS employee_name,
              COUNT(*) FILTER (WHERE ${DONE})                    AS shifts,
              COUNT(DISTINCT v.case_id) FILTER (WHERE ${DONE})   AS cases_worked,
              COALESCE(ROUND(SUM(EXTRACT(EPOCH FROM (v.check_out_at - v.check_in_at)) / 60)
                       FILTER (WHERE ${DONE})), 0)               AS minutes,
              COUNT(*) FILTER (WHERE ${PAYABLE})                 AS approved_shifts,
              COUNT(*) FILTER (WHERE ${AWAITING})                AS pending_shifts,
              COUNT(*) FILTER (WHERE ${DONE} AND v.pay_status = 'rejected') AS rejected_shifts
       ${WORKED_SHIFT}
         ${employeeId ? 'AND v.checked_in_by = :emp' : ''}
       GROUP BY v.checked_in_by, e.first_name, e.last_name`,
      shiftParams,
    ),
    sql.all(
      /* ปล่อยแล้วยังไม่ใช่ "ได้เงินแล้ว" — เงินออกจริงตอนรอบจ่ายถูกปิด (ดูโมดูล payroll)
         แยกสองตัวนี้ออกมาเพื่อให้ทั้งพนักงานและผู้จัดการตอบได้ว่ายังค้างจ่ายอยู่เท่าไหร่ */
      `SELECT p.employee_id,
              MAX(p.employee_name) AS employee_name,
              COALESCE(SUM(p.amount), 0) AS pay,
              COALESCE(SUM(p.amount) FILTER (WHERE ${PAYOUT_SETTLED}), 0)     AS paid_pay,
              COALESCE(SUM(p.amount) FILTER (WHERE NOT ${PAYOUT_SETTLED}), 0) AS unpaid_pay,
              COUNT(*)                                        AS payouts,
              COUNT(*) FILTER (WHERE ${PAYOUT_SETTLED})       AS paid_payouts,
              COALESCE(SUM(p.shifts), 0)  AS paid_shifts,
              COUNT(DISTINCT p.case_id)   AS cases_paid
       FROM case_payouts p
       WHERE substr(p.released_at, 1, 7) = :month
         ${employeeId ? 'AND p.employee_id = :emp' : ''}
       GROUP BY p.employee_id`,
      payParams,
    ),
  ]);

  /* รวมสองฝั่งด้วย employee_id — คนที่มีแต่ชั่วโมง (ยังไม่ปล่อยเงิน) หรือมีแต่เงิน
     (ปล่อยค่าจ้างของงานเดือนก่อน) ต้องขึ้นทั้งคู่ ไม่ใช่หายไปเพราะอีกฝั่งไม่มีแถว */
    const merged = new Map();
  const blank = (id, name) => ({
    employee_id: id,
    employee_name: name,
    shifts: 0,
    cases_worked: 0,
    minutes: 0,
    approved_shifts: 0,
    pending_shifts: 0,
    rejected_shifts: 0,
    pay: 0,
    paid_pay: 0,
    unpaid_pay: 0,
    payouts: 0,
    paid_payouts: 0,
    paid_shifts: 0,
    cases_paid: 0,
  });

  for (const r of shiftRows) {
    merged.set(r.employee_id, {
      ...blank(r.employee_id, r.employee_name),
      shifts: Number(r.shifts),
      cases_worked: Number(r.cases_worked),
      minutes: Number(r.minutes),
      approved_shifts: Number(r.approved_shifts),
      pending_shifts: Number(r.pending_shifts),
      rejected_shifts: Number(r.rejected_shifts),
    });
  }

  for (const r of payRows) {
    const row = merged.get(r.employee_id) ?? blank(r.employee_id, r.employee_name);
    merged.set(r.employee_id, {
      ...row,
      employee_name: row.employee_name ?? r.employee_name,
      pay: Number(r.pay),
      paid_pay: Number(r.paid_pay),
      unpaid_pay: Number(r.unpaid_pay),
      payouts: Number(r.payouts),
      paid_payouts: Number(r.paid_payouts),
      paid_shifts: Number(r.paid_shifts),
      cases_paid: Number(r.cases_paid),
    });
  }

  return (
    [...merged.values()]
      // employee_name ว่างได้ถ้าพนักงานถูกลบถาวร (LEFT JOIN) — กัน localeCompare ล้มทั้งรายงาน
      .sort((a, b) => (a.employee_name ?? '').localeCompare(b.employee_name ?? '', 'th'))
  );
}

/**
 * เคสที่พนักงานคนหนึ่งลงแรงในเดือนนั้น พร้อมยอดรวมของกะที่ทำในเคสนั้น — ที่มาของยอดในสรุปค่าตอบแทน
 * ให้กางดูได้ว่าเงินมาจากเคสไหน กี่กะ ไม่ใช่เห็นแค่ตัวเลขก้อนเดียว
 *
 * เคสที่ "ได้เงินเดือนนี้" ต้องขึ้นด้วยแม้ไม่มีกะในเดือนนี้เลย (ทำงานเดือนก่อน ปล่อยค่าจ้างเดือนนี้)
 * เดิมตั้งต้นจากกะของเดือนอย่างเดียว ยอด pay ในสรุป (นับตามวันปล่อย) จึงมีเงิน แต่กางดูแล้ว
 * ขึ้นว่า "เดือนนี้ยังไม่มีเคส" — ตัวเลขที่หาที่มาไม่เจอคือสิ่งที่ทำให้คนเลิกเชื่อรายงาน
 */
export function payoutCases(month, employeeId) {
  return sql
    .all(
      /* LEFT JOIN case_payouts — เคสที่ลงแรงแล้วแต่ผู้จัดการยังไม่ปล่อยค่าจ้าง ต้องขึ้นด้วย
         (ยอดเป็น 0 พร้อมป้ายว่ายังไม่ปล่อย) ไม่ใช่หายไปจนพนักงานนึกว่าไม่ได้ถูกนับ
         นับเฉพาะยอดที่ปล่อยในเดือนที่ขอ ให้ตรงกับ pay ของ attendanceReport เดือนเดียวกัน */
      `SELECT c.case_id, c.title, c.client_name, c.case_type, c.service_kind, c.status,
              c.closed_at, c.start_date, c.end_date,
              COUNT(*) FILTER (WHERE ${DONE}) AS shifts,
              COUNT(*) FILTER (WHERE ${AWAITING}) AS pending_shifts,
              MAX(v.visit_date) AS last_visit_date,
              f.name  AS format_name, g.name AS grade_name,
              pp.name AS physio_package_name, pp.sessions AS physio_sessions,
              COALESCE((SELECT SUM(p.amount) FROM case_payouts p
                        WHERE p.case_id = c.case_id AND p.employee_id = :emp
                          AND substr(p.released_at, 1, 7) = :month), 0) AS pay,
              COALESCE((SELECT SUM(p.amount) FROM case_payouts p
                        WHERE p.case_id = c.case_id AND p.employee_id = :emp), 0) AS pay_all_time,
              /* ยอดของเดือนนี้เป็นงวดที่เท่าไหร่ของเคส (เดือนเดียวอาจได้สองงวดถ้าปล่อยถี่)
                 พนักงานที่ตกลงไว้ว่า "เคสนี้แบ่งสองงวด" ต้องอ่านออกว่าที่ได้ไปคืองวดไหน
                 ไม่ใช่เห็นแค่ตัวเลขก้อนหนึ่งแล้วต้องเดาเองว่าครบหรือยัง */
              (SELECT string_agg(x.no::text, ', ' ORDER BY x.no)
                 FROM (SELECT DISTINCT p.installment_no AS no FROM case_payouts p
                       WHERE p.case_id = c.case_id AND p.employee_id = :emp
                         AND substr(p.released_at, 1, 7) = :month) x) AS installments,
              COALESCE((SELECT COUNT(DISTINCT p.installment_no) FROM case_payouts p
                        WHERE p.case_id = c.case_id), 0) AS case_installments
       FROM cases c
       LEFT JOIN case_visits v
              ON v.case_id = c.case_id
             AND v.checked_in_by = :emp
             AND v.check_in_at IS NOT NULL
             AND ${NOT_CANCELLED}
             AND to_char(v.check_in_at AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM') = :month
       LEFT JOIN pkg_service_formats f ON f.format_id = c.pkg_format_id
       LEFT JOIN pkg_grades g          ON g.grade_id  = c.pkg_grade_id
       LEFT JOIN physio_packages pp    ON pp.physio_package_id = c.physio_package_id
       WHERE v.visit_id IS NOT NULL
          OR EXISTS (SELECT 1 FROM case_payouts p
                     WHERE p.case_id = c.case_id AND p.employee_id = :emp
                       AND substr(p.released_at, 1, 7) = :month)
       GROUP BY c.case_id, c.title, c.client_name, c.case_type, c.service_kind, c.status,
                c.closed_at, c.start_date, c.end_date,
                f.name, g.name, pp.name, pp.sessions
       ORDER BY last_visit_date DESC NULLS LAST`,
      { emp: employeeId, month },
    )
    .then((rows) =>
      rows.map((r) => ({
        ...r,
        shifts: Number(r.shifts),
        pending_shifts: Number(r.pending_shifts),
        pay: Number(r.pay),
        pay_all_time: Number(r.pay_all_time),
        case_installments: Number(r.case_installments),
      })),
    );
}

// ---------- ปล่อยค่าจ้างของเคส (case_payouts) ----------

/**
 * คิวค่าจ้าง — เคสทุกใบที่มีเงินให้จัดการ พร้อมสถานะว่าปล่อยไปแล้วเท่าไหร่ เหลือกี่งวด
 *
 * มีไว้ให้หน้ารอบจ่ายทำงานเรื่องเงินได้จบในหน้าเดียว โดยไม่ต้องเด้งไปเปิดเคสทีละใบ —
 * เดิมการ "ปล่อยค่าจ้าง" ซ่อนอยู่ในหน้าเคส ซึ่งเป็นหน้าที่เปิดเพื่อดูเรื่องงาน (ตารางกะ รายงานอาการ)
 * คนที่กำลังทำเรื่องเงินจึงต้องสลับหน้าไปมาทีละเคส และไม่มีที่ไหนเลยที่เห็นภาพรวมว่า
 * "ตอนนี้มีเงินค้างต้องปล่อยกี่เคส รวมเท่าไหร่"
 *
 * เกณฑ์: ตั้งค่าจ้างไว้แล้ว + มีกะที่อนุมัติแล้วอย่างน้อยหนึ่งกะ (ไม่งั้นยังไม่รู้ว่าจะแบ่งให้ใคร)
 * pending = ยังปล่อยไม่ครบยอด · ส่งมาทั้งสองกลุ่มเพื่อให้ฝั่งหน้าจอสลับดู "ที่จ่ายครบแล้ว" ได้
 * โดยไม่ต้องยิงใหม่ (เคสทั้งระบบมีหลักร้อย ไม่ใช่หลักแสน — แบ่งหน้ายังไม่คุ้มความซับซ้อน)
 */
/**
 * ลำดับความสำคัญของคิวปล่อยค่าจ้าง — เลขน้อย = ต้องทำก่อน
 *
 *   1 ปิดเคสแล้วยังไม่จ่ายสักบาท   4 กำลังให้บริการ ยังไม่จ่าย
 *   2 ปิดเคสแล้วจ่ายไปบางส่วน      5 จับคู่แล้วรอเริ่ม (ยังไม่มีอะไรค้าง)
 *   3 ยังไม่ปิดเคสแต่เริ่มจ่ายแล้ว  6 จ่ายครบแล้ว
 *
 * เดิมเคยเรียงตามความเร่งแล้วเลิกไปเพราะอ่านไม่ออกว่าทำไมแถวนี้อยู่บนแถวนั้น —
 * รอบนี้จึงส่ง pay_priority กับ waiting_days กลับไปให้หน้าเว็บแสดงเหตุผลบนแถวด้วย
 */
/**
 * "เคสที่ยกเลิกแล้วแต่ยังมีเงินค้างพนักงาน" — ต้องมีกะที่เช็คอินจริง (ไม่นับกะที่ยกเลิก)
 * หรือเคยปล่อยเงินของเคสนี้ไปแล้ว · ต้องใช้ในบริบทที่มี `FROM cases c`
 *
 * เขียนที่เดียวแล้วใช้ทั้งคิวปล่อยค่าจ้าง (payQueue) และตัวนับเตือน (payroll/repo.js unreleasedCases)
 * — สองที่นี้ต้องนับเคสชุดเดียวกันเสมอ ไม่งั้นกระดิ่งบอกว่าไม่มีอะไรค้างแต่ในคิวมีแถวอยู่
 */
export const CANCELLED_WITH_WORK = `(
  EXISTS (SELECT 1 FROM case_visits cw WHERE cw.case_id = c.case_id
            AND cw.check_in_at IS NOT NULL AND cw.status <> 'cancelled')
  OR EXISTS (SELECT 1 FROM case_payouts cp WHERE cp.case_id = c.case_id)
)`;

/**
 * ตัวเศษกับตัวหารของค่าจ้างตามสัดส่วน (เคสที่ถูกยกเลิกกลางคัน) — ต้องใช้ในบริบทที่มี `FROM cases c`
 *
 *   ตัวเศษ = กะที่ "ไปทำมาจริง" คือเช็คอินแล้วและกะนั้นไม่ถูกยกเลิก
 *   ตัวหาร = กะที่ลงไว้ทั้งหมดของเคส รวมกะที่ถูกยกเลิกด้วย
 *
 * ตัวหารต้องนับกะที่ยกเลิกด้วย เพราะ cancel() ยกเลิกกะที่ยังไม่ได้ไปทุกกะทันทีที่กดยกเลิกเคส —
 * ถ้าไม่นับ ตัวหารจะเหลือเท่ากับตัวเศษเสมอ แล้วทุกเคสที่ยกเลิกจะกลายเป็น "ทำครบ" จ่ายเต็มยอดเหมา
 * ซึ่งตรงข้ามกับสิ่งที่ต้องการพอดี · กะที่คนยกเลิกเองระหว่างทาง (ลูกค้าขอข้ามวัน) ก็อยู่ในตัวหาร
 * ตามเดิม — วันนั้นอยู่ในแผนและพนักงานไม่ได้ไป จึงไม่ใช่เงินของเขา
 *
 * ไม่ใช้ "จำนวนวันตามสัญญา" (start_date → end_date) เป็นตัวหาร เพราะเคสจริงไม่ได้ลงกะทุกวัน
 * (สัปดาห์ละ 3 วันก็มี) ช่วงวันที่จึงไม่ใช่จำนวนงานที่ตกลงกันไว้ · ตารางกะคือแผนงานฉบับเดียว
 * ที่ระบบมีจริงและเป็นตัวเดียวกับที่ผู้จัดการเห็นบนหน้าเคส
 *
 * ตัวเศษนับเฉพาะกะที่ "ทำจบจริง": เช็คเอาท์แล้ว และผู้จัดการไม่ได้กดไม่อนุมัติ (ตรวจรอบ 6 พ.ย. 2569)
 * เดิมนับแค่เช็คอิน — กะที่ถูกปฏิเสธ (GPS ผิด/ทำงาน 0 นาที) หรือเปิดค้างไม่ได้ออก ดันสัดส่วนขึ้น
 * จ่ายเกินจริง · กะค้างที่ผู้จัดการปิดให้ (/adjust) จะมีเวลาออกแล้วจึงถูกนับตามปกติ
 */
export const WORKED_SHIFTS = `(SELECT COUNT(*) FROM case_visits wv
   WHERE wv.case_id = c.case_id AND wv.check_in_at IS NOT NULL AND wv.check_out_at IS NOT NULL
     AND wv.status <> 'cancelled' AND wv.pay_status IS DISTINCT FROM 'rejected')`;
export const PLANNED_SHIFTS = `(SELECT COUNT(*) FROM case_visits pv WHERE pv.case_id = c.case_id)`;

/* เคสที่ยกเลิกแล้วแต่มีคนไปทำงานมาจริง จัดชั้นเดียวกับเคสที่ปิด — งานจบไปแล้วทั้งคู่
   และเงินของกะที่ทำจริงต้องออก ไม่ใช่ค้างอยู่ท้ายคิวปนกับเคสที่ยังไม่เริ่ม */
const PAY_OVER = `q.status IN ('closed', 'cancelled')`;

/**
 * ยอดที่ระบบเสนอให้จ่ายทั้งเคส — ฝาแฝด SQL ของ suggestedPay() ด้านล่าง
 *
 * มีสองที่เพราะคนละงาน: ตัวนี้ใช้ "จัดลำดับ/คัดแถว" ในฐานข้อมูล ส่วน suggestedPay() เป็นตัวที่
 * ผลิต "ตัวเลขเงิน" ที่ส่งออกไปจริง — ถ้าสองตัวนี้ให้ผลต่างกัน อย่างมากที่สุดคือแถวเรียงผิดที่
 * ไม่ใช่เงินผิดก้อน · สูตรต้องตรงกัน แก้ที่ไหนต้องแก้อีกที่ (มีเทสคุมว่าแถวที่จ่ายครบตามสัดส่วนแล้ว
 * ต้องตกไปอยู่กลุ่ม "จ่ายครบ" ซึ่งจะล้มทันทีถ้าสองสูตรนี้เริ่มเพี้ยนจากกัน)
 */
const PAY_BASIS = `
  CASE
    WHEN q.status <> 'cancelled'                                  THEN q.staff_pay
    WHEN q.planned_shifts <= 0                                    THEN q.staff_pay
    WHEN q.worked_shifts >= q.planned_shifts                      THEN q.staff_pay
    ELSE GREATEST(
           LEAST(q.staff_pay,
                 ROUND((q.staff_pay * q.worked_shifts / q.planned_shifts)::numeric, 2)),
           q.released)
  END`;

const PAY_PRIORITY = `
  CASE
    WHEN ROUND(((${PAY_BASIS}) - q.released)::numeric, 2) <= 0 THEN 6
    WHEN ${PAY_OVER} AND q.released = 0                     THEN 1
    WHEN ${PAY_OVER}                                        THEN 2
    WHEN q.released > 0                                     THEN 3
    WHEN q.status = 'in_progress'                            THEN 4
    ELSE 5
  END`;

/**
 * วันที่เริ่มนับว่า "ค้าง" — ปิดเคสแล้วนับจากวันปิด ยังไม่ปิดนับจากวันกะแรก
 *
 * ไม่ใช้วันกะล่าสุดกับเคสที่ยังไม่ปิด — เคสที่ลากมาสามเดือนโดยไม่จ่ายอะไรเลยแต่เพิ่งมีกะเมื่อวาน
 * จะดูเหมือนเคสใหม่ ทั้งที่ค้างเงินนานที่สุดในรายการ
 *
 * LEFT(x, 10) เพราะคอลัมน์เวลาเป็น TEXT ปนสองรูปแบบ ('YYYY-MM-DD HH:MM:SS' กับ 'YYYY-MM-DD')
 */
const WAITING_SINCE = `
  CASE
    WHEN ${PAY_OVER}
      THEN COALESCE(LEFT(q.closed_at, 10), LEFT(q.cancelled_at, 10), LEFT(q.end_date, 10),
                    LEFT(q.first_visit_date, 10))
    ELSE COALESCE(LEFT(q.first_visit_date, 10), LEFT(q.start_date, 10), LEFT(q.created_at, 10))
  END`;

export function payQueue() {
  return sql
    .all(
      `WITH q AS (
        SELECT c.case_id, c.title, c.client_name, c.status, c.staff_pay, c.fee,
              c.case_type, c.service_kind, c.closed_at, c.cancelled_at, c.end_date,
              c.start_date, c.created_at,
              COALESCE(p.released, 0)     AS released,
              COALESCE(p.installments, 0) AS installments_used,
              COALESCE(w.workers, 0)      AS workers,
              w.worker_names,
              lv.last_visit_date,
              lv.first_visit_date,
              /* ฐานของ "ยอดที่ระบบเสนอ" ของเคสที่ยกเลิกกลางคัน — เกณฑ์เดียวกับ WORKED_SHIFTS/PLANNED_SHIFTS
                 แต่นับใน lv ก้อนเดียวกับวันกะแรก/ล่าสุด (optimize 11 พ.ย. 2569) — ฉบับซับคิวรีนับทีละเคส
                 สองรอบต่อแถว ทั้งคิวคือทุกเคสในประวัติ (3,000 เคส ≈ 80 ms ของ 145 ms) */
              COALESCE(lv.worked_shifts, 0)  AS worked_shifts,
              COALESCE(lv.planned_shifts, 0) AS planned_shifts,
              /* คอลัมน์ "หมายเหตุ" ของคิวปล่อยค่าจ้าง (ผู้ใช้ขอ 20 พ.ย. 2569) — เหตุผลยกเลิกเคส + หมายเหตุของงวดล่าสุดที่ปล่อย */
              c.cancel_reason,
              p.last_note AS last_payout_note
       FROM cases c
       LEFT JOIN (
         SELECT case_id, SUM(amount) AS released, COUNT(DISTINCT installment_no) AS installments,
                (array_agg(NULLIF(btrim(note), '') ORDER BY payout_id DESC) FILTER (WHERE NULLIF(btrim(note), '') IS NOT NULL))[1] AS last_note
         FROM case_payouts GROUP BY case_id
       ) p ON p.case_id = c.case_id

       /* คนที่จะได้เงินของเคสนี้ ต้องเป็นชุดเดียวกับที่แบ่งเงินจริง (ดู payShares) —
          ถ้านับแต่คนที่เช็คอิน เคสที่มอบหมายไว้แล้วแต่ยังไม่มีใครเช็คอินจะขึ้นว่า "0 คน"
          ทั้งที่กดปล่อยเงินได้และมีคนรับอยู่จริง ซึ่งอ่านแล้วเหมือนระบบพัง

          เอาชื่อมาด้วย ไม่ใช่แค่จำนวน — หน้านี้คือหน้าจ่ายเงิน คำถามแรกคือ "จ่ายให้ใคร"
          ส่วนเคสไหนนั้นรหัสเคสบอกอยู่แล้ว · UNION ตัดคนซ้ำให้ตั้งแต่ในตัวมันเอง */
       LEFT JOIN (
         SELECT u.case_id,
                COUNT(*)::int AS workers,
                string_agg(
                  COALESCE(e.first_name || ' ' || e.last_name, '(พนักงานที่ถูกลบแล้ว)'),
                  ' · ' ORDER BY e.first_name, e.last_name
                ) AS worker_names
         FROM (
           SELECT v.case_id, v.checked_in_by AS employee_id FROM case_visits v
           WHERE ${NOT_CANCELLED} AND v.checked_in_by IS NOT NULL AND ${notPartnerStaff('v.checked_in_by')}
           UNION
           SELECT v.case_id, v.assigned_to FROM case_visits v
           WHERE ${NOT_CANCELLED} AND v.assigned_to IS NOT NULL AND ${notPartnerStaff('v.assigned_to')}
           UNION
           SELECT c2.case_id, c2.assigned_to FROM cases c2 WHERE c2.assigned_to IS NOT NULL
           /* ทีมดูแลเคส / คนที่เคยได้งวด / คนที่ตั้งส่วนแบ่งไว้ — ชุดเดียวกับ payShares ไม่งั้นหัวแถว
              ขึ้นชื่อคนเดียว ทั้งที่แผงจ่ายเงินให้กรอกยอดของสองคน */
           UNION
           SELECT t.case_id, t.employee_id FROM case_team t
           UNION
           SELECT p2.case_id, p2.employee_id FROM case_payouts p2 WHERE p2.employee_id IS NOT NULL
           UNION
           SELECT sh.case_id, sh.employee_id FROM case_pay_shares sh
         ) u
         LEFT JOIN employees e ON e.employee_id = u.employee_id
         GROUP BY u.case_id
       ) w ON w.case_id = c.case_id

       /* กะแรก = จุดเริ่มนับว่าค้างมานานแค่ไหน · กะล่าสุดยังใช้ที่อื่น ดึงมาพร้อมกันในซับคิวรีเดียว */
       LEFT JOIN (
         SELECT v.case_id,
                MAX(v.visit_date) FILTER (WHERE ${NOT_CANCELLED}) AS last_visit_date,
                MIN(v.visit_date) FILTER (WHERE ${NOT_CANCELLED}) AS first_visit_date,
                /* = PLANNED_SHIFTS (ทุกกะรวมที่ยกเลิก) · = WORKED_SHIFTS (ทำจบจริงและไม่ถูกปฏิเสธ) */
                COUNT(*) AS planned_shifts,
                COUNT(*) FILTER (WHERE v.check_in_at IS NOT NULL AND v.check_out_at IS NOT NULL
                                   AND v.status <> 'cancelled' AND v.pay_status IS DISTINCT FROM 'rejected') AS worked_shifts,
                /* = เงื่อนไขกะใน CANCELLED_WITH_WORK (เช็คอินแล้วและกะไม่ถูกยกเลิก) — ใช้ใน WHERE ข้างล่างเท่านั้น
                   ไม่อยู่ในรายการคอลัมน์ของ q จึงไม่ออกไปกับคำตอบ */
                COUNT(*) FILTER (WHERE v.check_in_at IS NOT NULL AND v.status <> 'cancelled') AS checked_in_shifts
         FROM case_visits v
         GROUP BY v.case_id
       ) lv ON lv.case_id = c.case_id

       WHERE c.staff_pay IS NOT NULL
         /* ตัด unassigned ทิ้งเพราะยังไม่มีใครรับงาน จ่ายไปก็ไม่รู้จะจ่ายให้ใคร

            เคสที่ยกเลิกเคยถูกตัดทิ้งทั้งหมดด้วยเหตุผลว่า "งานไม่ได้เกิดขึ้น" ซึ่งจริงแค่ครึ่งเดียว:
            ลูกค้าโทรยกเลิกวันที่ 4 ทั้งที่ลงกะไว้ 10 วัน พนักงานไปทำมาแล้ว 3 วัน — cancel() ตั้งใจ
            ไม่แตะกะที่เช็คอินไปแล้วเพราะงานนั้นเกิดขึ้นจริง และ releasePay ก็ยอมให้ปล่อยเงินของเคส
            ที่ยกเลิกอยู่แล้ว แต่คิวนี้กลับไม่โชว์ → เงินค่าจ้างของกะที่ทำจริงหายจากสายตาผู้จัดการ
            ทันทีที่กดยกเลิกเคส ไม่มี error ไม่มีกระดิ่ง (พนักงานเห็นในหน้าค่าตอบแทนของตัวเองอยู่
            ฝ่ายเดียว) · เอากลับเข้าคิวเฉพาะใบที่มีคนไปทำจริงหรือเคยปล่อยเงินไปแล้ว
            เคสที่ยกเลิกก่อนเริ่มงาน (ส่วนใหญ่) ยังไม่ขึ้นคิวเหมือนเดิม */
         /* "ยกเลิกแต่มีงานจริง" = CANCELLED_WITH_WORK เป๊ะ แต่อ่านจากก้อนที่ JOIN ไว้แล้ว (ปรับความเร็ว 13 พ.ย. 2569):
              มีกะที่เช็คอินและไม่ถูกยกเลิก  ⇔ lv.checked_in_shifts > 0
              เคยปล่อยค่าจ้าง               ⇔ มีแถวใน p (GROUP BY case_id ของ case_payouts)
            เดิม planner แปลง EXISTS เป็น hash ของกะที่เช็คอินแล้ว "ทั้งตาราง" เพื่อเช็คเคสยกเลิกไม่กี่ใบ */
         AND (c.status IN ('assigned', 'in_progress', 'closed')
              OR (c.status = 'cancelled' AND (COALESCE(lv.checked_in_shifts, 0) > 0 OR p.case_id IS NOT NULL)))
      )
      SELECT r.*,
             /* คิดฝั่ง server ด้วยวันที่ไทย — นาฬิกาเครื่องผู้ใช้ตั้งผิดแล้วตัวเลขนี้เพี้ยนทันที */
             CASE
               WHEN r.waiting_since IS NULL THEN NULL
               ELSE ((now() AT TIME ZONE 'Asia/Bangkok')::date - r.waiting_since::date)
             END AS waiting_days
      FROM (
        SELECT q.*, ${PAY_PRIORITY} AS pay_priority, ${WAITING_SINCE} AS waiting_since
        FROM q
      ) r
      /* เรียงด้วยยอดที่ระบบเสนอ ไม่ใช่ยอดเหมา — เคสที่ยกเลิกแล้วจ่ายครบตามกะที่ไปจริง
         ต้องตกไปอยู่กลุ่ม "จ่ายครบ" (6) ไม่ใช่ค้างอยู่หัวคิวตลอดไปด้วยยอดที่จะไม่มีวันจ่าย */
      /* ในกลุ่มเดียวกันเอาค้างนานที่สุดขึ้นก่อน · NULLS LAST = ยังไม่มีอะไรค้างให้เร่ง
         created_at ปิดท้ายให้ลำดับคงที่ ไม่สลับไปมาระหว่างการโหลดสองครั้ง */
      ORDER BY r.pay_priority,
               r.waiting_since ASC NULLS LAST,
               r.created_at DESC,
               r.case_id DESC`,
    )
    .then((rows) =>
      rows.map((r) => {
        const total = Number(r.staff_pay);
        const released = Math.round(Number(r.released) * 100) / 100;
        const worked_shifts = Number(r.worked_shifts);
        const planned_shifts = Number(r.planned_shifts);
        const suggested = suggestedPay(total, {
          status: r.status,
          worked_shifts,
          planned_shifts,
          released,
        });
        return {
          ...r,
          staff_pay: total,
          fee: r.fee == null ? null : Number(r.fee),
          released,
          // ยอดเหมาลบที่ปล่อยไปแล้ว = เพดานที่ผู้จัดการพิมพ์เองได้สูงสุด (ไม่ใช่ยอดที่ระบบเสนอ)
          remaining: Math.round((total - released) * 100) / 100,
          worked_shifts,
          planned_shifts,
          suggested_pay: suggested,
          suggested_remaining: Math.round((suggested - released) * 100) / 100,
          prorated: suggested < total,
          installments_used: Number(r.installments_used),
          workers: Number(r.workers),
        };
      }),
    );
}

/**
 * หนึ่งเคสแบ่งจ่ายได้กี่งวด — เพดานอยู่ที่ชั้นนี้ ไม่ใช่ที่ฐานข้อมูล (ดูเหตุผลใน db/schema.sql)
 *
 * ค่าปริยายของการจ่ายคือ "ทีเดียวจบ" — เพดานนี้คือขอบบนของกรณีที่ตกลงกันว่าจะซอย
 * ไม่ใช่จำนวนงวดที่ทุกเคสต้องมี · เกินห้างวดคือการทยอยจ่ายทีละนิดจนทั้งพนักงานและผู้จัดการ
 * ไล่ไม่ทันว่าเคสหนึ่งจ่ายไปแล้วเท่าไหร่ เหลือเท่าไหร่
 */
export const MAX_INSTALLMENTS = 5;

/** ปัดเป็นสตางค์ — เงินไม่มีทศนิยมที่สาม และ 0.1 + 0.2 ของ JS ก็ไม่ควรโผล่มาในสลิป */
const round = (n) => Math.round(n * 100) / 100;

/**
 * ยอดค่าจ้างทั้งเคสที่ระบบเสนอ — "ข้อเสนอ" ไม่ใช่เพดาน (เพดานยังเป็นยอดเหมาเหมือนเดิม)
 *
 * ดร.ธงชัย 25 ต.ค. 2569: *"จ่ายบางส่วนแต่ก็คืนไม่ครบครับ เคสยกเลิก · ยกเลิกได้ครับ
 * กะที่ยังอยู่ไม่ต้องจ่าย"* → เคสที่ถูกยกเลิกกลางคัน จ่ายตามกะที่พนักงานไปทำจริงเท่านั้น
 * กะที่เหลือ (ถูกยกเลิกไปพร้อมเคส) ไม่เป็นเงินของใคร
 *
 * เคสที่ไม่ได้ยกเลิก (รวมเคสที่ปิดตามปกติ) ได้ยอดเหมาเต็มเหมือนเดิมทุกบาท — การปิดเคสคือ
 * "งานจบตามที่ตกลง" ส่วนการยกเลิกคือ "งานไม่ได้เกิดจนครบ" สองอย่างนี้คนละเรื่องกัน
 *
 * กันพังสามทาง:
 *   · ไม่มีกะลงไว้เลย (ตกลงเหมาแบบไม่ลงตาราง) = ไม่มีตัวหาร → จ่ายเต็มตามเดิม ไม่หารศูนย์
 *   · ไปครบหรือเกินแผน → จ่ายเต็ม ไม่คิดสัดส่วนให้เกินยอดเหมา
 *   · ห้ามเสนอต่ำกว่ายอดที่ปล่อยไปแล้ว — เงินที่ออกไปแล้วเรียกคืนผ่านระบบไม่ได้ ถ้าเสนอต่ำกว่า
 *     ยอดคงเหลือจะติดลบแล้วหน้าจอจะอ่านเหมือนระบบคิดว่าพนักงานติดหนี้บริษัทอยู่
 */
export function suggestedPay(staffPay, { status, worked_shifts, planned_shifts, released = 0 } = {}) {
  if (staffPay == null) return null;
  const total = round(Number(staffPay));
  if (status !== 'cancelled') return total;

  const planned = Number(planned_shifts ?? 0);
  const worked = Number(worked_shifts ?? 0);
  if (!(planned > 0) || worked >= planned) return total;

  const prorated = round((total * worked) / planned);
  return Math.min(total, Math.max(prorated, round(Number(released ?? 0))));
}

/**
 * น้ำหนักของแต่ละคนในการแบ่งค่าจ้างของเคส
 *
 * ค่าปริยาย = หารเท่ากันทุกคนที่อยู่ในเคสนี้ (สองคนคนละครึ่ง สามคนหารสาม)
 * ไม่ผูกกับจำนวนกะและไม่ผูกกับว่ากะถูกยืนยันหรือยัง — งานหนึ่งเคสไม่ได้แบ่งกันเป็นกะๆ
 * เท่าๆ กันอยู่แล้ว คนที่ไปน้อยครั้งอาจรับกะที่หนักกว่า และเรื่องพวกนี้ตกลงกันด้วยปากเปล่า
 * ไม่ได้อยู่ในตารางกะ · ตารางกะจึงเป็นเรื่องของ "การมาทำงาน" ไม่ใช่ตัวหารเงิน
 *
 * ถ้าตกลงกันไว้เป็นอย่างอื่น (case_pay_shares) ใช้ยอดที่ตกลงเป็นน้ำหนักแทน —
 * ตกลงกันว่า 9,000 กับ 6,000 ทุกงวดก็แบ่งกัน 60:40 ไม่ว่างวดนั้นจะปล่อยเท่าไหร่
 *
 * "มีข้อตกลง" ดูที่มีแถวไหม ไม่ใช่ดูว่ายอดมากกว่าศูนย์ไหม — ตั้ง 0 ให้ใครคือการตกลงว่า
 * คนนั้นไม่รับค่าจ้างของเคสนี้ ซึ่งต่างจากยังไม่เคยตั้ง
 */
export function weightsFor(shares) {
  const agreed = shares.some((r) => r.share != null);
  return shares.map((r) => (agreed ? (r.share ?? 0) : 1));
}

/**
 * แบ่งเงินของงวดหนึ่งให้ผู้รับหลายคน — "เกลี่ยให้ไล่ทันเป้าหมาย" ไม่ใช่แบ่งเฉพาะเงินก้อนนี้
 *
 * เคสที่มีพนักงานคนเดียวไม่มีอะไรต้องคิด แต่พอมีหลายคนแล้วแบ่งจ่ายหลายงวด การแบ่งเงิน
 * ทีละงวดโดยดูแค่งวดนั้นให้ผลที่ผิดถาวร เพราะรายชื่อคนที่ "พร้อมรับ" ของแต่ละงวดไม่เท่ากัน:
 *
 *   เคสค่าจ้าง 15,000 · สมชายกับสมหญิงตกลงหารครึ่ง (คนละ 7,500)
 *   งวดที่ 1 ปล่อย 7,000 ตอนที่สมหญิงยังไม่มีกะที่อนุมัติ → สมชายได้ 7,000 คนเดียว
 *   งวดที่ 2 ปล่อย 8,000 ตอนที่ทั้งคู่พร้อมแล้ว
 *     → ถ้าหารครึ่งเฉพาะงวดนี้: คนละ 4,000 · รวมทั้งเคส สมชาย 11,000 · สมหญิง 4,000
 *   ทั้งที่ตกลงกันว่าคนละครึ่ง และไม่มีใครเลือกให้เป็นแบบนั้น — มันเป็นผลข้างเคียงของ
 *   "วันที่กดปล่อยงวดแรก" ล้วนๆ ซึ่งไม่ควรมีผลกับใครได้เท่าไหร่
 *
 * ตัวนี้คิดจากปลายทางแทน: ถ้าเงินที่ปล่อยไปแล้วบวกงวดนี้คือ T แต่ละคนควรมีสะสม T×(น้ำหนักของตัวเอง/น้ำหนักรวม)
 * ส่วนที่ยังขาดของแต่ละคนคือสิทธิ์ในงวดนี้ แล้วเอาเงินของงวดมาแบ่งตามส่วนที่ขาดนั้น
 *   → งวดที่ 2 ข้างบน: เป้าหมายคนละ 7,500 · สมชายขาด 500 สมหญิงขาด 7,500
 *     ได้ 500 กับ 7,500 · รวมทั้งเคสคนละ 7,500 พอดี — งวดหลังแก้ความเอียงของงวดก่อนให้เอง
 *
 * ใครที่ได้เกินส่วนของตัวเองไปแล้ว (ส่วนที่ขาดติดลบ) ถูกตัดเป็น 0 ไม่ใช่ให้เขาคืนเงิน —
 * เงินที่ออกไปแล้วเรียกคืนผ่านระบบไม่ได้ ทำได้แค่ไม่จ่ายเพิ่มจนกว่าคนอื่นจะไล่ทัน
 * (ถ้ายอดที่เหลือไม่พอให้ทุกคนถึงเป้า ทุกคนที่ยังขาดจะโดนหารลดตามส่วนเท่าๆ กัน)
 *
 * เศษการปัดตกที่ "คนสุดท้ายที่ยังมีส่วนได้" ไม่ใช่แถวสุดท้ายเฉยๆ — แถวสุดท้ายอาจเป็นคนที่ได้ 0
 * ในงวดนี้ การโยนเศษให้เขาคือการสร้างก้อนเงิน 1 สตางค์ที่ไม่มีเหตุผลจะอธิบาย
 */
export function allocateShares(shares, amount) {
  const weights = weightsFor(shares);
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  if (totalWeight === 0) return [];

  // เป้าหมาย = เงินทั้งหมดของเคสที่จะปล่อยไปแล้วหลังจบงวดนี้ (ของเดิม + ของงวดนี้)
  const target = shares.reduce((s, r) => s + (r.paid ?? 0), 0) + amount;

  const rows = shares.map((r, i) => ({
    ...r,
    owed: Math.max(0, round((target * weights[i]) / totalWeight - (r.paid ?? 0))),
  }));

  /* ผลรวมของส่วนที่ขาดมากกว่า amount เสมอเมื่อ amount > 0 (พิสูจน์: ผลรวมก่อนตัดลบ = amount พอดี
     การตัดลบเป็นศูนย์มีแต่จะทำให้มากขึ้น) — เช็คไว้กัน amount = 0 ที่หลุดมาถึงตรงนี้ ไม่ให้หารศูนย์ */
  const totalOwed = rows.reduce((s, r) => s + r.owed, 0);
  if (totalOwed === 0) return [];

  for (const r of rows) r.amount = round((amount * r.owed) / totalOwed);

  const receivers = rows.filter((r) => r.owed > 0);
  const allocated = receivers.slice(0, -1).reduce((s, r) => s + r.amount, 0);
  receivers[receivers.length - 1].amount = round(amount - allocated);

  return rows;
}

/**
 * สถานะค่าจ้างของเคสหนึ่งใบ — ผู้จัดการต้องเห็นก่อนกดปล่อยว่าเหลือเท่าไหร่ และจะแบ่งให้ใครบ้าง
 *
 * released = ปล่อยไปแล้วรวมเท่าไหร่ · remaining = ยอดเหมาลบที่ปล่อยไปแล้ว
 * split    = ถ้ากดปล่อยยอดคงเหลือตอนนี้ ใครจะได้เท่าไหร่ (สัดส่วนตามกะที่อนุมัติแล้ว)
 *
 * ตัวเลขชุด installment_* คือกติกา "แบ่งจ่ายได้ไม่เกิน 3 งวดต่อเคส" ที่ต้องเห็นก่อนกด
 * ไม่ใช่ไปเจอตอนถูกปฏิเสธ — เพราะงวดสุดท้ายคือจุดที่ตัดสินใจกลับไม่ได้: กรอกน้อยกว่ายอดคงเหลือ
 * แล้วเงินส่วนที่เหลือจะปล่อยไม่ได้อีกเลย ต้องถอนงวดที่ปล่อยผิดคืนก่อนถึงจะแก้ได้
 */
export async function payStatus(caseId) {
  const [row, split, payouts] = await Promise.all([
    sql.one(
      /* เลขงวดที่ใช้อยู่ทั้งหมด — ดู installmentSlots (เลขงวดเดิมไม่เลื่อน แต่งวดที่ถอนคืนแล้วได้ช่องคืน) */
      `SELECT c.staff_pay, c.fee, c.status, c.carried_staff_paid,
              ${WORKED_SHIFTS}  AS worked_shifts,
              ${PLANNED_SHIFTS} AS planned_shifts,
              COALESCE((SELECT SUM(p.amount) FROM case_payouts p WHERE p.case_id = c.case_id), 0) AS released,
              ${INSTALLMENT_NOS_SQL('c.case_id')} AS installment_nos
       FROM cases c WHERE c.case_id = :id`,
      { id: caseId },
    ),
    payShares(sql, caseId),
    listPayouts(caseId),
  ]);
  if (!row) return null;

  const total = row.staff_pay == null ? null : Number(row.staff_pay);
  const fee = row.fee == null ? null : Number(row.fee);
  const released = round(Number(row.released));
  /* ค่าจ้างที่จ่ายพนักงานไปแล้วนอกระบบ (เคสกลางทาง) — ไม่ใช่รายการปล่อยในระบบ (รอบจ่ายเงินเดือนจะได้ไม่ดึงไปจ่ายซ้ำ)
     แต่ต้องหักออกจากยอดที่ยังปล่อยได้ */
  const paidOutside = round(Number(row.carried_staff_paid ?? 0));
  const slots = installmentSlots(row.installment_nos);

  /* ข้อตกลงส่วนแบ่ง: มีแถวไหม และรวมแล้วเท่ากับค่าจ้างของเคสหรือเปล่า
     ไม่ตรงได้จริงเมื่อค่าจ้างของเคสถูกแก้ทีหลัง หรือคนที่ตกลงไว้ถูกลบออกจากทะเบียน —
     ปล่อยต่อได้ (สัดส่วนยังใช้ได้) แต่ต้องฟ้อง ไม่ใช่เกลี่ยเงียบๆ ตามตัวเลขที่ไม่มีใครยืนยันแล้ว */
  const agreedRows = split.filter((r) => r.share != null);
  const agreedTotal = agreedRows.length ? round(agreedRows.reduce((n, r) => n + r.share, 0)) : null;

  /* ยอดที่ระบบเสนอ — เท่ากับยอดเหมาทุกเคส ยกเว้นเคสที่ยกเลิกกลางคัน (ดู suggestedPay) */
  const worked_shifts = Number(row.worked_shifts);
  const planned_shifts = Number(row.planned_shifts);
  const suggested = suggestedPay(total, { status: row.status, worked_shifts, planned_shifts, released });

  return {
    staff_pay: total,

    /* ค่าบริการที่เก็บลูกค้า กับส่วนที่เหลืออยู่ที่บริษัท — ไม่ได้เก็บเป็นช่องของตัวเอง
       คำนวณจาก fee - staff_pay ตอนอ่าน จึงไม่มีวันขัดกันเอง (ดูเหตุผลใน db/schema.sql)
       ต้องเห็นตรงนี้เพราะคนตั้งยอดคิดเป็น "เคส 20,000 บริษัทเอา 5,000 พนักงานได้ 15,000"
       ไม่ใช่ "staff_pay = 15,000" ลอยๆ ที่ไม่รู้ว่าเทียบกับอะไร */
    fee,
    company_share: fee == null || total == null ? null : round(fee - total),

    has_agreement: agreedRows.length > 0,
    agreed_total: agreedTotal,
    agreement_matches: agreedTotal == null || total == null ? true : agreedTotal === round(total),

    released,
    paid_outside: paidOutside,
    // เพดานที่พิมพ์เองได้สูงสุด — ยอดเหมาลบที่ปล่อยไปแล้ว (และที่จ่ายนอกระบบ) ไม่ถูกตัดด้วยสัดส่วน
    remaining: total == null ? null : round(total - released - paidOutside),

    /* ยอดที่ระบบเสนอให้ปล่อย (ค่าปริยายของช่อง "ยอดงวดนี้") กับที่มาของมัน —
       หน้าจอต้องอธิบายได้ว่าทำไมยอดไม่เท่ายอดเหมา ไม่งั้นผู้จัดการจะคิดว่าตัวเลขเพี้ยน */
    status: row.status,
    worked_shifts,
    planned_shifts,
    suggested_pay: suggested,
    suggested_remaining: suggested == null ? null : Math.max(0, round(suggested - released - paidOutside)),
    prorated: suggested != null && total != null && suggested < total,

    shares: split,
    payouts,

    max_installments: MAX_INSTALLMENTS,
    installments_used: slots.used,
    // เคสเก่าที่ปล่อยเกินเพดานมาก่อนกติกานี้มีอยู่จริง — คุมไม่ให้เหลือติดลบ
    installments_left: slots.left,
    next_installment: slots.next,
    is_final_installment: slots.left === 1,
  };
}

/** เลขงวดที่ยังใช้อยู่ของเคส (ไม่ซ้ำ) — c = นิพจน์ case_id */
const INSTALLMENT_NOS_SQL = (c) =>
  `ARRAY(SELECT DISTINCT p.installment_no FROM case_payouts p WHERE p.case_id = ${c} ORDER BY 1)`;

/**
 * ช่องงวดของเคส (ตรวจ 11 พ.ย. 2569) — เดิมงวดถัดไป = เลขงวดสูงสุด + 1
 * ถอนงวดกลาง (เช่น งวด 3 จาก 5) แล้วช่องไม่ถูกคืน: เลขสูงสุดยังเป็น 5 → ปล่อยเงินที่เหลือไม่ได้อีกเลย
 * ตอนนี้: เลขงวดที่ปล่อยไปแล้วไม่เลื่อน (สลิปที่ออกไปแล้วยังตรง) · งวดถัดไป = เลขที่ว่างตัวแรก
 *         นับงวดที่ใช้ = จำนวนเลขงวดที่ยังมีเงินอยู่จริง (งวดที่ถอนหมดแล้วไม่นับ)
 */
export function installmentSlots(nos) {
  const used = new Set((nos ?? []).map(Number));
  let next = 1;
  while (used.has(next)) next += 1;
  const left = next > MAX_INSTALLMENTS ? 0 : Math.max(0, MAX_INSTALLMENTS - used.size);
  return { used: used.size, next, left };
}

/**
 * ผู้มีส่วนได้ของเคสนี้ = ทุกคนที่อยู่ในเคส ไม่ว่ากะจะครบหรือถูกยืนยันแล้วหรือยัง
 *
 * รวมห้าทาง: คนที่เคยเช็คอิน · คนที่ถูกนัดกะไว้ · คนที่ถูกมอบหมายทั้งเคส · คนในทีมดูแลเคส · คนที่เคยได้เงินของเคสนี้
 * (บวกคนที่ตั้งส่วนแบ่งไว้) — เกณฑ์เดิมคือ "ต้องมีกะที่อนุมัติแล้ว" ซึ่งแปลว่าเคสที่พนักงาน
 * ลืมเช็คอินทั้งเคส จ่ายเงินไม่ได้เลยทั้งที่งานเกิดขึ้นจริงและเคสปิดไปแล้ว
 *
 * ตารางกะเป็นเรื่องของ "การมาทำงาน" — มีไว้ตรวจว่าใครมาสาย/ขาด ไม่ใช่ประตูของเงิน
 * ประตูของเงินคือคนกดปล่อย ซึ่งเป็นการตัดสินใจของผู้จัดการที่เห็นงานจริงอยู่แล้ว
 *
 * ต้องรวมคนที่เคยได้เงินไปแล้วเสมอ แม้ตอนนี้จะไม่มีกะเหลืออยู่ (กะถูกยกเลิกทีหลัง) —
 * ไม่งั้นเงินที่จ่ายให้เขาไปแล้วจะหายจากฐานการเกลี่ย แล้วงวดถัดไปจะคิดเป้าหมายของคนอื่นต่ำกว่าจริง
 *
 * paid = ได้ไปแล้วเท่าไหร่จากเคสนี้ (ทุกงวดรวมกัน) คือฐานของการเกลี่ยใน allocateShares
 */
function payShares(tx, caseId) {
  return tx
    .all(
      /* รวมรายชื่อจากสามทางก่อน แล้วค่อยดึงตัวเลขของแต่ละทางมาแปะ — เขียนเป็น FULL OUTER JOIN
         ซ้อนกันสามชั้นได้เหมือนกัน แต่ COALESCE ของ employee_id จะยาวจนอ่านไม่ออกว่าใครคือใคร */
      `WITH people AS (
         -- คนของพาร์ทเนอร์ไม่ร่วมแบ่งค่าจ้างของเคส — บริษัทได้เป็นรายครั้ง (partners/repo.js)
         SELECT v.checked_in_by AS employee_id FROM case_visits v
         WHERE v.case_id = :id AND ${NOT_CANCELLED} AND v.checked_in_by IS NOT NULL AND ${notPartnerStaff('v.checked_in_by')}
         UNION
         SELECT v.assigned_to FROM case_visits v
         WHERE v.case_id = :id AND ${NOT_CANCELLED} AND v.assigned_to IS NOT NULL AND ${notPartnerStaff('v.assigned_to')}
         UNION
         SELECT c.assigned_to FROM cases c
         WHERE c.case_id = :id AND c.assigned_to IS NOT NULL
         UNION
         /* คนในทีมดูแลเคสเป็นผู้ร่วมงานเท่ากับคนหลัก — ไม่ใส่ไว้ = คนในทีมที่ยังไม่มีกะ
            (หรือลืมเช็คอิน) ถูกเลือกเป็นผู้รับเงินไม่ได้เลย ทั้งตอนปล่อยและตอนตั้งส่วนแบ่ง */
         SELECT t.employee_id FROM case_team t WHERE t.case_id = :id
         UNION
         SELECT p.employee_id FROM case_payouts p
         WHERE p.case_id = :id AND p.employee_id IS NOT NULL
         UNION
         SELECT sh.employee_id FROM case_pay_shares sh WHERE sh.case_id = :id
       ),
       /* จำนวนกะที่ทำจบแล้วจริง — เก็บไว้เป็นข้อมูลประกอบเท่านั้น ไม่ได้เอาไปคิดเงิน
          (ไม่กรองด้วย pay_status แล้ว เพราะการยืนยันกะไม่ใช่ประตูของเงินอีกต่อไป) */
       worked AS (
         SELECT v.checked_in_by AS employee_id,
                COUNT(*)::int   AS shifts,
                GREATEST(0, COALESCE(ROUND(SUM(
                  EXTRACT(EPOCH FROM (v.check_out_at - v.check_in_at)) / 60)), 0))::int AS minutes
         FROM case_visits v
         WHERE v.case_id = :id
           AND v.check_out_at IS NOT NULL
           AND ${NOT_CANCELLED}
           AND v.checked_in_by IS NOT NULL
           AND ${notPartnerStaff('v.checked_in_by')}
         GROUP BY v.checked_in_by
       ),
       received AS (
         SELECT p.employee_id,
                MAX(p.employee_name) AS employee_name,
                SUM(p.amount)        AS paid
         FROM case_payouts p
         WHERE p.case_id = :id AND p.employee_id IS NOT NULL
         GROUP BY p.employee_id
       )
       SELECT pe.employee_id,
              /* ไล่จากชื่อในทะเบียนก่อน แล้วค่อยชื่อ ณ ตอนที่ปล่อยเงิน — ใช้ WORKER_NAME ตรงๆ ไม่ได้
                 เพราะมันมีตัวสำรองเป็น "(พนักงานที่ถูกลบแล้ว)" อยู่ในตัวแล้ว ชื่อจริงที่เก็บไว้บนก้อนเงิน
                 จึงไม่มีวันได้ใช้ ทั้งที่มันคือสิ่งเดียวที่บอกได้ว่าเงินก้อนนั้นเคยจ่ายให้ใคร */
              COALESCE(e.first_name || ' ' || e.last_name, r.employee_name, '(พนักงานที่ถูกลบแล้ว)') AS employee_name,
              COALESCE(w.shifts, 0)  AS shifts,
              COALESCE(w.minutes, 0) AS minutes,
              COALESCE(r.paid, 0)    AS paid,
              sh.share               AS share
       FROM people pe
       LEFT JOIN worked   w  ON w.employee_id  = pe.employee_id
       LEFT JOIN received r  ON r.employee_id  = pe.employee_id
       LEFT JOIN case_pay_shares sh ON sh.case_id = :id AND sh.employee_id = pe.employee_id
       LEFT JOIN employees e ON e.employee_id = pe.employee_id
       ORDER BY COALESCE(w.shifts, 0) DESC, pe.employee_id`,
      { id: caseId },
    )
    .then((rows) =>
      rows.map((r) => ({
        ...r,
        shifts: Number(r.shifts),
        minutes: Number(r.minutes),
        paid: round(Number(r.paid)),
        // null = ยังไม่เคยตั้งข้อตกลงให้คนนี้ · 0 = ตกลงว่าไม่รับ — สองอย่างนี้ต้องไม่ยุบเป็นค่าเดียวกัน
        share: r.share == null ? null : round(Number(r.share)),
      })),
    );
}

/**
 * ตั้ง (หรือล้าง) ข้อตกลงส่วนแบ่งของเคส — ส่งรายการว่างมา = กลับไปหารเท่ากันตามปกติ
 *
 * เขียนทับทั้งชุดเสมอ ไม่ใช่แก้ทีละคน เพราะส่วนแบ่งเป็นของที่ต้องมองพร้อมกันทั้งเคส:
 * แก้ของคนหนึ่งโดยไม่แตะคนอื่น = ผลรวมไม่ตรงกับค่าจ้างของเคสทันที
 */
export function setPayShares(caseId, rows, actor) {
  return transaction(async (tx) => {
    const people = await payShares(tx, caseId);
    const nameOf = (id) => people.find((r) => r.employee_id === id)?.employee_name ?? id;

    await tx.run('DELETE FROM case_pay_shares WHERE case_id = :id', { id: caseId });

    for (const r of rows) {
      await tx.run(
        `INSERT INTO case_pay_shares (case_id, employee_id, share, updated_by, updated_by_name)
         VALUES (:case_id, :emp, :share, :by, :by_name)`,
        {
          case_id: caseId,
          emp: r.employee_id,
          share: round(r.share),
          by: actor?.employee_id ?? null,
          by_name: actor?.name ?? null,
        },
      );
    }

    await logEvent(
      tx,
      caseId,
      'pay_shares',
      rows.length === 0
        ? 'ล้างข้อตกลงส่วนแบ่ง — กลับไปหารเท่ากันทุกคน'
        : `ตั้งส่วนแบ่งค่าจ้าง — ${rows
            .map((r) => `${nameOf(r.employee_id)} ${round(r.share).toLocaleString('th-TH')}`)
            .join(' · ')}`,
      actor,
    );
  }).then(() => payStatus(caseId));
}

/** ยอดที่ปล่อยไปแล้วของเคส พร้อมสถานะว่าเข้ารอบจ่ายไปหรือยัง */
export function listPayouts(caseId) {
  return sql
    .all(
      `SELECT p.payout_id, p.installment_no, p.employee_id, p.employee_name, p.amount, p.shifts, p.minutes,
              p.due_date, p.released_at, p.released_by_name, p.note,
              pi.run_id, pr.status AS run_status
       FROM case_payouts p
       LEFT JOIN payroll_payout_lines pl ON pl.payout_id = p.payout_id
       LEFT JOIN payroll_items pi ON pi.item_id = pl.item_id
       LEFT JOIN payroll_runs  pr ON pr.run_id  = pi.run_id
       WHERE p.case_id = :id
       ORDER BY p.payout_id DESC`,
      { id: caseId },
    )
    .then((rows) =>
      rows.map((r) => ({ ...r, amount: Number(r.amount), installment_no: Number(r.installment_no) })),
    );
}

/**
 * ปล่อยค่าจ้างของเคสหนึ่งงวด แล้วแบ่งตามสัดส่วนกะที่แต่ละคนทำจริง
 *
 * ยอดที่ปล่อยกลายเป็นตัวเลขตายตัวทันที ไม่คิดสดจากอะไรอีกเลย — แก้ค่าจ้างของเคสทีหลัง
 * หรือเพิ่ม/ลบกะทีหลัง ก็ไม่กระทบยอดที่ปล่อยไปแล้ว (ต่างจากของเดิมที่ทุกอย่างขยับตลอดเวลา)
 *
 * หนึ่งครั้งที่กด = หนึ่งงวดของเคส (ไม่เกิน MAX_INSTALLMENTS งวด) ต่อให้แตกเป็นหลายแถวเพราะมี
 * ผู้รับหลายคน ทุกแถวก็ถือเลขงวดเดียวกัน — เคส 20,000 ที่ตกลงจ่ายสองงวดจึงอ่านได้ว่า
 * "งวดที่ 1 = 7,000 · งวดที่ 2 = 13,000" ไม่ใช่กองก้อนเงินที่ต้องมานั่งไล่จับคู่เอง
 *
 * เพดานงวดตรวจ "ในทรานแซกชันเดียวกับที่นับ" ไม่ใช่ตรวจที่ route แล้วค่อยมาเขียน:
 * ผู้จัดการสองคนกดปล่อยพร้อมกันคนละหน้าจอ ทั้งคู่จะอ่านเจอว่าเหลืออีกหนึ่งงวดเหมือนกัน
 * แล้วเคสก็จะมี 4 งวดโดยไม่มีอะไรฟ้อง (route ยังตรวจอยู่ ไว้ตอบข้อความที่อ่านรู้เรื่อง —
 * ชั้นนี้คือชั้นที่กันของจริง)
 *
 * shares (ไม่บังคับ) = ผู้จัดการกำหนดเองว่าใครได้เท่าไหร่ในงวดนี้ ไม่ส่งมา = ให้ระบบเกลี่ยให้
 * (ดู allocateShares) การเกลี่ยของระบบเป็น "ข้อเสนอ" เสมอ เพราะเงินที่ตกลงกับพนักงานแต่ละคน
 * เป็นเรื่องที่คุยกันเป็นรายกรณี — คนที่รับกะกลางคืนหรือเคสยาก อาจได้มากกว่าสัดส่วนกะของตัวเอง
 * ซึ่งไม่มีทางอนุมานจากข้อมูลในระบบได้เลย
 *
 * ผลรวมของ shares ต้องเท่ากับ amount เป๊ะ ไม่ใช่ "เอา amount ไปเกลี่ยตาม shares อีกที" —
 * ตัวเลขที่ผู้จัดการเห็นบนหน้าจอตอนกด ต้องเป็นตัวเลขเดียวกับที่ลงฐานข้อมูล ไม่มีการคิดใหม่ระหว่างทาง
 */
/**
 * ตรวจส่วนแบ่งที่ผู้จัดการกรอกเอง แล้วแปะข้อมูลผู้รับ (ชื่อ/กะ/นาที) กลับเข้าไป
 *
 * ตรวจสามอย่างที่พังแล้วเงียบ: จ่ายให้คนที่ไม่เกี่ยวกับเคสนี้ · ใส่ชื่อคนเดิมซ้ำสองบรรทัด
 * (สองแถวคนเดียวกันในงวดเดียว อ่านยังไงก็เหมือนจ่ายซ้ำ) · ผลรวมไม่ตรงกับยอดของงวด
 * ซึ่งอันสุดท้ายคืออันที่อันตรายที่สุด — ยอดเหมาของเคสจะไม่มีทางลงตัวอีกเลยถ้าปล่อยผ่าน
 */
function applyChosenShares(shares, chosen, amount) {
  const known = new Map(shares.map((r) => [r.employee_id, r]));

  const stranger = chosen.find((c) => !known.has(c.employee_id));
  if (stranger) return { reason: 'unknown_employee', employee_id: stranger.employee_id };

  const ids = new Set(chosen.map((c) => c.employee_id));
  if (ids.size !== chosen.length) return { reason: 'duplicate_employee' };

  const sum = round(chosen.reduce((n, c) => n + c.amount, 0));
  const target = round(amount);
  if (sum !== target) return { reason: 'share_sum_mismatch', sum };

  const rows = chosen.map((c) => ({ ...known.get(c.employee_id), amount: round(c.amount) }));

  /* ผลรวมที่ "ปัดรายคนแล้ว" ต้องเท่ายอดของงวดเป๊ะ ไม่ใช่แค่ผลรวมก่อนปัด
     ตัวตรวจข้างบนดูผลรวมดิบ แต่สิ่งที่ลงฐานข้อมูลคือยอดของแต่ละคนที่ปัดแล้วทีละบรรทัด
     กรอกเศษย่อยกว่าสตางค์ (0.125 สองบรรทัด = 0.25 ผ่านด่าน) ปัดแล้วได้ 0.13 + 0.13 = 0.26
     ส่วนเกินนั้นเป็นเงินจริงที่ทำให้ยอดปล่อยสะสมทะลุค่าจ้างของเคส (remaining ติดลบ
     แล้วเคสขึ้นว่า "จ่ายครบ" ทั้งที่จ่ายเกิน) ส่วนทางขาดก็เหลือเศษที่ปล่อยต่อไม่ได้
     โยนส่วนต่างให้บรรทัดที่ได้มากที่สุดซึ่งได้เงินอยู่แล้ว — ไม่สร้างก้อนสตางค์ให้คนที่ไม่รับงวดนี้
     ไม่มีใครได้เงินเลย (ทุกบรรทัดปัดลงเป็นศูนย์) = ปฏิเสธไปตรงๆ ดีกว่าเดาว่าจะยัดให้ใคร */
  const drift = round(target - rows.reduce((n, r) => n + r.amount, 0));
  if (drift !== 0) {
    const biggest = rows.filter((r) => r.amount > 0).sort((a, b) => b.amount - a.amount)[0];
    if (!biggest || round(biggest.amount + drift) <= 0) return { reason: 'share_sum_mismatch', sum };
    biggest.amount = round(biggest.amount + drift);
  }

  return { rows };
}

/**
 * ตรวจยอดที่กำลังจะปล่อยกับ snapshot ล่าสุดภายใน transaction
 *
 * ต้องเรียกหลังล็อกแถว cases แล้วเท่านั้น: คำขอปล่อยเงินทุกคำขอของเคสเดียวกันจึงต่อคิวกัน
 * และอ่าน SUM(case_payouts) หลังคำขอก่อนหน้า commit แล้ว ไม่ใช้ remaining เก่าจากหน้าเว็บ
 */
/**
 * suggestedTotal (ไม่บังคับ) = ยอดทั้งเคสที่ระบบเสนอ (ดู suggestedPay) ใช้เป็น "ค่าปริยาย"
 * ตอนไม่ระบุยอดเท่านั้น — เพดานยังเป็นยอดเหมาเหมือนเดิม ผู้จัดการพิมพ์เกินยอดที่เสนอได้
 * ไม่ส่งมา = พฤติกรรมเดิมทุกประการ (ค่าปริยาย = ยอดคงเหลือเต็ม)
 */
export function assessReleaseCapacity(staffPay, releasedAmount, requestedAmount, suggestedTotal) {
  const released = round(Number(releasedAmount ?? 0));
  if (staffPay == null) return { reason: 'staff_pay_not_set', staff_pay: null, released, remaining: null };

  const staff_pay = round(Number(staffPay));
  const remaining = round(staff_pay - released);
  if (remaining <= 0) return { reason: 'fully_released', staff_pay, released, remaining };

  /* เคสที่ยกเลิกกลางคันแล้วจ่ายครบตามกะที่ไปจริงไปแล้ว — "กดปล่อยที่เหลือ" ต้องไม่เทยอดของ
     กะที่ไม่มีใครไปออกมาเงียบๆ · ยังจ่ายเพิ่มได้ถ้าผู้จัดการตั้งใจ แต่ต้องพิมพ์ยอดเองเท่านั้น */
  const suggested = suggestedTotal == null ? staff_pay : round(Number(suggestedTotal));
  const suggestedRemaining = Math.max(0, Math.min(remaining, round(suggested - released)));
  if (requestedAmount == null && suggestedRemaining <= 0) {
    return { reason: 'prorated_fully_released', staff_pay, released, remaining, suggested_pay: suggested };
  }

  // ไม่ส่งยอดมา = ปล่อยยอดที่ระบบเสนอ "ล่าสุด" ที่เพิ่งอ่านภายใต้ lock ไม่ใช่ค่าจาก request ก่อนเข้า transaction
  const amount = requestedAmount == null ? suggestedRemaining : round(Number(requestedAmount));
  if (!Number.isFinite(amount) || amount <= 0) {
    return { reason: 'invalid_amount', staff_pay, released, remaining, amount };
  }
  if (amount > remaining) {
    return { reason: 'amount_exceeds_remaining', staff_pay, released, remaining, amount };
  }

  return { staff_pay, released, remaining, amount };
}

let payReleaseRequestReady = null;
export function ensurePayReleaseRequestSchema() {
  return (payReleaseRequestReady ??= (async () => {
    await sql.run(`ALTER TABLE case_payouts ADD COLUMN IF NOT EXISTS request_id UUID`);
    await sql.run(`CREATE UNIQUE INDEX IF NOT EXISTS uq_case_payouts_request_id
      ON case_payouts (request_id) WHERE request_id IS NOT NULL`);
  })().catch((err) => {
    payReleaseRequestReady = null;
    throw err;
  }));
}

export async function findPayReleaseRequest(requestId) {
  await ensurePayReleaseRequestSchema();
  return sql.one(
    `SELECT case_id, installment_no FROM case_payouts WHERE request_id = :request_id`,
    { request_id: requestId },
  );
}

export async function releasePay(caseId, { request_id, amount: requestedAmount, note, due_date, shares: chosen }, actor) {
  await ensurePayReleaseRequestSchema();
  try {
    return await transaction(async (tx) => {
    /* จองแถวเคสก่อนอ่านทั้งยอดและเลขงวด — case_payouts เป็น "แถวที่ยังไม่มี" จึงล็อกตรงๆ ไม่ได้
       คำขอของเคสเดียวกันทุกคำขอต้องผ่าน lock นี้ แล้ว statement ถัดไปจึงเห็น payout ที่คำขอก่อนหน้า commit */
    const lockedCase = await tx.one(
      'SELECT case_id, staff_pay, carried_staff_paid FROM cases WHERE case_id = :id FOR UPDATE',
      { id: caseId },
    );
    if (!lockedCase) return { released: [], reason: 'not_found' };

    const existing = await tx.one(
      `SELECT case_id, installment_no FROM case_payouts WHERE request_id = :request_id`,
      { request_id },
    );
    if (existing) {
      return existing.case_id === caseId
        ? { released: [], replayed: true, installment_no: existing.installment_no }
        : { released: [], reason: 'idempotency_conflict' };
    }

    const { installment_nos: installmentNos, released: releasedInSystem } = await tx.one(
      `SELECT ${INSTALLMENT_NOS_SQL(':id')} AS installment_nos,
              COALESCE((SELECT SUM(amount) FROM case_payouts WHERE case_id = :id), 0) AS released`,
      { id: caseId },
    );
    const slots = installmentSlots(installmentNos);
    /* ค่าจ้างที่จ่ายนอกระบบ (เคสกลางทาง) นับรวมเป็นยอดที่จ่ายไปแล้วตอนคิดเพดาน — ปล่อยได้แค่ส่วนที่เหลือจริง */
    const releasedAmount = Number(releasedInSystem) + Number(lockedCase.carried_staff_paid ?? 0);

    /* นับกะใหม่ในทรานแซกชันเดียวกัน ไม่ใช้เลขที่หน้าเว็บถือมา — ยกเลิกเคสหรือเพิ่ม/ลบกะ
       ระหว่างที่ผู้จัดการเปิดหน้าค้างไว้ แล้วตัวหารเปลี่ยนไปโดยไม่มีใครเห็น */
    const basis = await tx.one(
      `SELECT c.status, ${WORKED_SHIFTS} AS worked_shifts, ${PLANNED_SHIFTS} AS planned_shifts
       FROM cases c WHERE c.case_id = :id`,
      { id: caseId },
    );
    const suggested = suggestedPay(lockedCase.staff_pay, {
      status: basis?.status,
      worked_shifts: basis?.worked_shifts,
      planned_shifts: basis?.planned_shifts,
      released: releasedAmount,
    });

    const capacity = assessReleaseCapacity(lockedCase.staff_pay, releasedAmount, requestedAmount, suggested);
    if (capacity.reason) return { released: [], ...capacity };
    const { amount } = capacity;

    // งวดถัดไป = เลขงวดที่ว่างตัวแรก (งวดที่ถอนคืนแล้วได้ช่องคืน · ดู installmentSlots)
    const installment = slots.next;
    if (slots.left === 0) {
      return { released: [], reason: 'installment_limit', installments_used: slots.used };
    }

    /* เหลือด่านเดียว: ต้องรู้ว่าจะจ่ายให้ใคร — เคสที่ไม่มีทั้งคนเช็คอิน ไม่มีคนถูกนัด
       และไม่มีคนถูกมอบหมาย คือเคสที่ยังไม่มีใครทำ จ่ายไม่ได้เพราะไม่รู้จะจ่ายให้ใคร
       (ไม่ได้เช็ค "กะอนุมัติแล้ว" อีกแล้ว — ดูเหตุผลใน payShares) */
    const shares = await payShares(tx, caseId);
    if (shares.length === 0) return { released: [], reason: 'no_one_in_case' };
    /* เคสหลายคนที่ยังไม่ได้ตกลงส่วนแบ่ง — ต้องบอกมาว่าใครได้เท่าไหร่ ไม่หารเท่ากันให้เอง
       (หารตามหัวทำให้คนที่อยู่ในทีมแต่ไม่ได้ทำกะได้เท่าคนที่ทำงานจริง โดยไม่มีใครตั้งใจ) */
    if (!chosen && shares.length > 1 && !shares.some((r) => r.share != null)) {
      return { released: [], reason: 'shares_required' };
    }

    const split = chosen ? applyChosenShares(shares, chosen, amount) : { rows: allocateShares(shares, amount) };
    if (split.reason) return { released: [], amount, ...split };

    /* ก้อน 0 บาทไม่ต้องบันทึก — คนที่ไม่ได้ส่วนแบ่งในงวดนี้ (ยังไม่มีกะ หรือได้ล่วงหน้าไปแล้ว)
       ไม่ใช่ "ได้ศูนย์บาท" แต่คือ "ไม่มีรายการในงวดนี้" ซึ่งอ่านต่างกันมากบนสลิปและในประวัติ */
    const rows = split.rows.filter((r) => r.amount > 0);
    if (rows.length === 0) return { released: [], reason: 'nothing_to_pay' };

    const released = [];
    for (const [index, r] of rows.entries()) {
      const { payout_id } = await tx.one(
        `INSERT INTO case_payouts
           (case_id, installment_no, employee_id, employee_name, amount, shifts, minutes,
            due_date, released_by, released_by_name, note, request_id)
         VALUES (:case_id, :installment, :employee_id, :employee_name, :amount, :shifts, :minutes,
                 :due_date, :by, :by_name, :note, :request_id)
         RETURNING payout_id`,
        {
          case_id: caseId,
          installment,
          due_date: due_date ?? null,
          employee_id: r.employee_id,
          employee_name: r.employee_name,
          amount: r.amount,
          shifts: r.shifts,
          minutes: r.minutes,
          by: actor?.employee_id ?? null,
          by_name: actor?.name ?? null,
          note: note ?? null,
          request_id: index === 0 ? request_id : null,
        },
      );
      released.push({ ...r, payout_id, installment_no: installment });
    }

    /* ประวัติต้องบอกว่าใครได้เท่าไหร่ ไม่ใช่แค่ยอดรวมของงวด — เคสที่มีหลายคนแล้วมีคนทักทีหลังว่า
       "ทำไมได้ไม่เท่ากัน" คำตอบต้องอยู่ในบรรทัดเดียวนี้ ไม่ใช่ต้องไปไล่ทีละก้อน
       และต้องแยกด้วยว่าเป็นการเกลี่ยของระบบหรือผู้จัดการกำหนดเอง — คนละเรื่องกันเวลาย้อนกลับมาดู */
    const who = rows.map((r) => `${r.employee_name} ${r.amount.toLocaleString('th-TH')}`).join(' · ');
    await logEvent(
      tx,
      caseId,
      'pay_released',
      `ปล่อยค่าจ้างงวดที่ ${installment}/${MAX_INSTALLMENTS} จำนวน ${amount.toLocaleString('th-TH')} บาท` +
        `${due_date ? ` (นัดจ่าย ${due_date})` : ''}${chosen ? ' · กำหนดส่วนแบ่งเอง' : ''} — ${who}`,
      actor,
    );

    return { released, installment_no: installment };
    });
  } catch (err) {
    if (err?.code !== '23505') throw err;
    const existing = await findPayReleaseRequest(request_id);
    if (!existing) throw err;
    return existing.case_id === caseId
      ? { released: [], replayed: true, installment_no: existing.installment_no }
      : { released: [], reason: 'idempotency_conflict' };
  }
}

/**
 * ถอนยอดที่ปล่อยไปแล้วคืน — ได้เฉพาะก้อนที่ยังไม่เข้ารอบจ่ายที่ปิดแล้ว
 * (เข้ารอบร่างอยู่ก็ถอนได้ แถวใน payroll_payout_lines หายตาม CASCADE ยอดของรอบจึงลดลงเอง)
 */
export async function payoutCancellationForUpdate(tx, caseId, payoutId) {
  /* อ่านแค่ run_id เพื่อรู้ว่าจะต้องเข้าคิว lock แถวไหนก่อน — ยังไม่ใช้ status จาก snapshot นี้ตัดสิน */
  const initial = await tx.one(
    `SELECT p.payout_id, pi.run_id
     FROM case_payouts p
     LEFT JOIN payroll_payout_lines pl ON pl.payout_id = p.payout_id
     LEFT JOIN payroll_items pi ON pi.item_id = pl.item_id
     WHERE p.payout_id = :id AND p.case_id = :case_id`,
    { id: payoutId, case_id: caseId },
  );
  if (!initial) return { reason: 'not_found' };

  const expectedRunId = initial.run_id ?? null;
  let lockedRun = null;
  if (expectedRunId) {
    // lock order เดียวกับ payroll repo: run ก่อน แล้วค่อย case/payout
    lockedRun = await tx.one(
      'SELECT run_id, status FROM payroll_runs WHERE run_id = :id FOR UPDATE',
      { id: expectedRunId },
    );
  }

  /* releasePay ล็อก cases ก่อนเพิ่ม payout งวดใหม่ — การถอนใช้ lock เดียวกันเพื่อให้ยอดรวมของเคสไม่ขยับครึ่งทาง */
  await tx.one('SELECT case_id FROM cases WHERE case_id = :id FOR UPDATE', { id: caseId });

  const row = await tx.one(
    `SELECT payout_id, installment_no, employee_name, amount
     FROM case_payouts
     WHERE payout_id = :id AND case_id = :case_id
     FOR UPDATE`,
    { id: payoutId, case_id: caseId },
  );
  if (!row) return { reason: 'not_found' };

  /* re-read หลังได้ lock ทั้งหมดแล้ว — rebuild/remove/cancel อาจเปลี่ยน binding ระหว่าง initial lookup กับตรงนี้ */
  const linked = await tx.one(
    `SELECT pi.run_id, pr.status AS run_status
     FROM payroll_payout_lines pl
     JOIN payroll_items pi ON pi.item_id = pl.item_id
     JOIN payroll_runs pr ON pr.run_id = pi.run_id
     WHERE pl.payout_id = :id`,
    { id: payoutId },
  );
  const currentRunId = linked?.run_id ?? null;

  // ห้ามไล่ไป lock รอบใหม่หลังจับ case/payout แล้ว เพราะจะกลับลำดับ lock และเสี่ยง deadlock — ให้ client retry
  if (currentRunId !== expectedRunId || (expectedRunId && !lockedRun)) {
    return { reason: 'state_changed' };
  }
  if (linked?.run_status === 'paid' || lockedRun?.status === 'paid') {
    return { reason: 'already_paid' };
  }
  if (linked && linked.run_status !== 'draft') return { reason: 'state_changed' };

  return { row };
}

export async function cancelPayout(caseId, payoutId, actor) {
  return transaction(async (tx) => {
    const state = await payoutCancellationForUpdate(tx, caseId, payoutId);
    if (state.reason) return { ok: false, reason: state.reason };
    const { row } = state;

    const removed = await tx.run(
      'DELETE FROM case_payouts WHERE payout_id = :id AND case_id = :case_id',
      { id: payoutId, case_id: caseId },
    );
    if (removed !== 1) throw new Error(`รายการค่าจ้าง ${payoutId} หายไปหลังได้ row lock`);
    await logEvent(
      tx,
      caseId,
      'pay_released',
      `ถอนค่าจ้างงวดที่ ${row.installment_no} ที่ปล่อยไว้คืน ${Number(row.amount).toLocaleString('th-TH')} บาท (${row.employee_name})`,
      actor,
    );
    return { ok: true };
  });
}

/** เคสที่ยังทำอยู่ของพนักงานคนหนึ่ง (ยังไม่ปิด/ยกเลิก) — โชว์เป็นจำนวนงานที่ถืออยู่ ไม่ใช่ยอดเงิน */
export function openCaseCount(employeeId) {
  return sql
    .one(
      `SELECT COUNT(*) AS n FROM cases
       WHERE assigned_to = :emp AND status IN ('assigned', 'in_progress')`,
      { emp: employeeId },
    )
    .then((r) => Number(r.n));
}

/**
 * ตารางงานรายเดือน — ทุกเคส (ทั้ง Homecare และกายภาพบำบัด) ลงตาม"วันนัดจริง" ที่ลงไว้ในหน้าจัดการเคส
 *
 * เดิม Homecare ลากยาวทั้งช่วง start_date..end_date แต่เปลี่ยนมาใช้วันนัดเหมือนกายภาพ:
 * พนักงานไปเป็นวันๆ ตามที่นัด ไม่ใช่ทุกวันในช่วงสัญญา ปฏิทินจึงตรงกับงานจริงมากกว่า
 * ผลที่ตามมา: เคสที่ยังไม่ได้ลงวันนัดจะไม่ขึ้นบนปฏิทิน (ต้องลงวันนัดในหน้าจัดการเคสก่อน)
 *
 * ตัดวันที่ยกเลิกออก เพราะวันนั้นไม่ได้ไปทำงานจริง
 * วันที่เก็บเป็น TEXT 'YYYY-MM-DD' — เทียบแบบข้อความให้ลำดับตรงกับเวลาอยู่แล้ว ไม่ต้อง cast
 */
export async function calendar({ year, month, employee_id }) {
  const monthStart = `${year}-${month}-01`;
  // ต้นเดือนถัดไป — ใช้ '<' แทนการหาวันสุดท้ายของเดือน (ไม่ต้องสนใจ 28/29/30/31)
  const next = new Date(Number(year), Number(month), 1);
  const nextMonthStart = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-01`;
  const params = { month_start: monthStart, next_month: nextMonthStart };

  /*
   * กรองเฉพาะงานของพนักงานคนเดียว — ไม่ส่งมาคือดูตารางรวมทุกคน
   * ต้องดูทั้งคนที่ถูกนัดในกะ (v.assigned_to) และผู้รับผิดชอบของเคส (c.assigned_to)
   * เพราะกะหนึ่งมอบให้คนอื่นแทนได้ ถ้ากรองแค่ระดับเคสจะไม่เห็นกะที่คนนี้ถูกฝากไปทำจริง
   * ใส่พารามิเตอร์เฉพาะตอนใช้จริง เพราะตัวแปลง :name จะไล่หาชื่อจาก SQL ที่มีอยู่จริงเท่านั้น
   */
  // กะที่ส่งให้พาร์ทเนอร์ (partners/) ยังไม่มีคน = ของบริษัทนั้น ไม่ใช่ของผู้รับผิดชอบเคส
  const staffFilter = employee_id ? `AND ${VISIT_OWNER} = :employee_id` : '';
  if (employee_id) params.employee_id = employee_id;

  /* ช่องครบตามเดิม — เคยลองตัดช่องที่หน้าปฏิทินไม่ใช้ออก (13 พ.ย. 2569) แต่ผู้ใช้ API นี้รายอื่น
     (เช่น ตัวนับกะที่ยังไม่มีคนจาก visit_status) อ่านช่องเหล่านี้อยู่ จึงคืนรูปแบบเดิมทุกช่อง */
  const visits = await sql.all(
    `SELECT c.case_id, c.title, c.case_type, c.status, c.service_kind, c.physio_package_id,
            c.client_name,
            cu.name AS customer_name,
            v.visit_id, v.visit_date, v.status AS visit_status,
            v.planned_start, v.planned_end,
            v.check_in_at, v.check_out_at,
            -- คนที่ไปทำงานกะนี้จริง = คนที่ถูกนัดในกะ ถ้าไม่ได้ระบุก็ใช้ผู้รับผิดชอบของเคส
            -- (ต้องตรงกับเงื่อนไขกรองด้านบน ไม่งั้นกรองชื่อหนึ่งแต่เห็นอีกชื่อ)
            ${VISIT_OWNER}                           AS assigned_to,
            CASE WHEN v.partner_id IS NOT NULL THEN ve.first_name || ' ' || ve.last_name
                 ELSE COALESCE(ve.first_name || ' ' || ve.last_name, ce.first_name || ' ' || ce.last_name) END AS assigned_name,
            CASE WHEN v.partner_id IS NOT NULL THEN ve.position ELSE COALESCE(ve.position, ce.position) END AS assigned_position,
            v.partner_id, v.partner_status,
            (SELECT pt.name FROM partners pt WHERE pt.partner_id = v.partner_id) AS partner_name,
            -- กะนี้ลงรายงานแล้วหรือยัง — หน้าตารางงานวาดลายคาดสีขาวให้กะที่เสร็จแล้วและมีรายงาน (30 พ.ย. 2569)
            EXISTS (SELECT 1 FROM case_reports r WHERE r.visit_id = v.visit_id) AS has_report
     FROM case_visits v
     JOIN cases c ON c.case_id = v.case_id
     LEFT JOIN employees ve ON ve.employee_id = v.assigned_to
     LEFT JOIN employees ce ON ce.employee_id = c.assigned_to
     LEFT JOIN customers cu ON cu.customer_id = c.customer_id
     WHERE v.status <> 'cancelled'
       AND v.visit_date >= :month_start
       AND v.visit_date <  :next_month
       ${staffFilter}
     ORDER BY v.visit_date, v.planned_start NULLS LAST, v.visit_id`,
    params,
  );

  // แนบ state (รอเช็คอิน/กำลังทำงาน/เสร็จ/ขาดงาน) ให้ปฏิทินระบายสีตามการเช็คอินได้
  return visits.map((v) => ({ ...withVisitState(v), kind: 'visit' }));
}

/** สรุปเคส — ไม่ส่งปีมาคือรวมทุกปี, ส่งปีอย่างเดียวคือทั้งปีนั้น, ส่งปี+เดือนคือเดือนนั้น */
export async function summary(period) {
  await ensureAddonLink();
  await promoteDueAddons();
  const where = [];
  const params = {};
  periodFilter(period, where, params);
  // แพ็กกายภาพเสริมนับรวมกับเคส Homecare แม่ — กติกาเดียวกับรายการเคส ตัวเลขสองหน้าจึงตรงกัน (ตรวจ 10 พ.ย. 2569)
  where.push(foldAddonsSql(where));
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const [byStatus, byType, totals] = await Promise.all([
    sql.all(`SELECT status, COUNT(*) AS count FROM cases c ${clause} GROUP BY status`, params),
    /* แยกตามประเภทบริการ (ประเภทเคสไม่มีให้เลือกแล้ว) — เคสเก่าที่ตั้งแค่ประเภทเคสเป็นกายภาพก็นับเป็นกายภาพ */
    sql.all(
      `SELECT CASE WHEN ${PHYSIO_CASE_SQL} THEN 'physio' ELSE 'homecare' END AS service_kind,
              COUNT(*) AS count
       FROM cases c ${clause} GROUP BY 1`,
      params,
    ),
    sql.one(`SELECT COUNT(*) AS total FROM cases c ${clause}`, params),
  ]);

  const toNumber = (rows) => rows.map((row) => ({ ...row, count: Number(row.count) }));

  return {
    year: period?.year ?? null,
    month: period?.month ?? null,
    total: Number(totals.total),
    by_status: toNumber(byStatus),
    by_service: toNumber(byType),
  };
}

/**
 * ข้อมูลกราฟหน้าภาพรวม (ดร.ธงชัย 30 ต.ค. 2569 "design dashboard ใหม่ อยากได้ chart เพิ่ม") — คำขอเดียวได้ครบสามกราฟ
 *   visits    กะรายวัน 14 วันที่ผ่านมา + 7 วันข้างหน้า แยกตามสถานะกะ (สถานะคิดด้วย withVisitState ตัวเดียวกับปฏิทิน)
 *   monthly   เคสที่เปิดรายเดือน 12 เดือนล่าสุด แยก Homecare / กายภาพ (นับตาม created_at เหมือนตัวกรองปี/เดือน)
 *   workload  พนักงานที่ถือเคสที่ยังเดินอยู่มากที่สุด 8 คน — นับทั้งผู้รับผิดชอบหลักและคนในทีม + กะ 7 วันข้างหน้า
 * ไม่มีเงินในนี้เลย — HR เปิดหน้าภาพรวมได้เหมือนผู้จัดการ
 */
export const DASHBOARD_PAST_DAYS = 14;
export const DASHBOARD_NEXT_DAYS = 7;

export async function dashboardCharts(now = new Date()) {
  const today = isoDateTH(now);
  const shift = (days) => isoDateTH(new Date(now.getTime() + days * 86_400_000));
  const from = shift(-(DASHBOARD_PAST_DAYS - 1));
  const to = shift(DASHBOARD_NEXT_DAYS);

  const [visitRows, monthRows, workRows] = await Promise.all([
    sql.all(
      `SELECT v.visit_date, v.status, v.check_in_at, v.check_out_at, v.planned_start, v.planned_end
       FROM case_visits v
       WHERE v.status <> 'cancelled' AND v.visit_date BETWEEN :from AND :to`,
      { from, to },
    ),
    sql.all(
      `WITH months AS (
         SELECT to_char(generate_series(
                  date_trunc('month', :today::date) - interval '11 months',
                  date_trunc('month', :today::date), interval '1 month'), 'YYYY-MM') AS month
       )
       SELECT m.month,
              COUNT(c.case_id) FILTER (WHERE NOT ${PHYSIO_CASE_SQL}) AS homecare,
              COUNT(c.case_id) FILTER (WHERE ${PHYSIO_CASE_SQL})     AS physio
       FROM months m
       LEFT JOIN cases c ON LEFT(c.created_at, 7) = m.month AND c.status <> 'cancelled'
       GROUP BY m.month ORDER BY m.month`,
      { today },
    ),
    sql.all(
      `WITH holders AS (
         SELECT c.assigned_to AS employee_id, c.case_id, true AS lead
         FROM cases c WHERE c.status IN ('assigned', 'in_progress') AND c.assigned_to IS NOT NULL
         UNION
         SELECT t.employee_id, t.case_id, false
         FROM case_team t JOIN cases c ON c.case_id = t.case_id
         WHERE c.status IN ('assigned', 'in_progress')
       )
       SELECT e.employee_id, e.first_name, e.last_name, e.nickname, e.position,
              COUNT(DISTINCT h.case_id) AS cases,
              COUNT(DISTINCT h.case_id) FILTER (WHERE h.lead) AS lead_cases,
              (SELECT COUNT(*) FROM case_visits v
                WHERE v.assigned_to = e.employee_id AND v.status = 'scheduled' AND v.check_in_at IS NULL
                  AND v.visit_date BETWEEN :today AND :next) AS upcoming_visits
       FROM holders h JOIN employees e ON e.employee_id = h.employee_id
       GROUP BY e.employee_id
       ORDER BY cases DESC, upcoming_visits DESC, e.employee_id
       LIMIT 8`,
      { today, next: to },
    ),
  ]);

  // ทุกวันในช่วงต้องมีแถว (วันว่าง = 0 ทุกสถานะ) ไม่งั้นแกนเวลาของกราฟกระโดดข้ามวัน
  const STATES = ['scheduled', 'working', 'done', 'stale', 'missed'];
  const days = new Map();
  for (let d = -(DASHBOARD_PAST_DAYS - 1); d <= DASHBOARD_NEXT_DAYS; d++) {
    days.set(shift(d), Object.fromEntries(STATES.map((s) => [s, 0])));
  }
  for (const v of visitRows) {
    const { state } = withVisitState(v, now);
    const day = days.get(v.visit_date);
    if (day && state in day) day[state] += 1;
  }

  return {
    today,
    visits: [...days].map(([date, counts]) => ({ date, ...counts })),
    monthly: monthRows.map((r) => ({ month: r.month, homecare: Number(r.homecare), physio: Number(r.physio) })),
    workload: workRows.map((r) => ({
      ...r,
      cases: Number(r.cases),
      lead_cases: Number(r.lead_cases),
      upcoming_visits: Number(r.upcoming_visits),
    })),
  };
}

/**
 * ปี/เดือนที่มีเคสอยู่จริง (ใหม่ไปเก่า) — ให้ dropdown แสดงเฉพาะช่วงที่มีข้อมูล ไม่ต้องไล่เดือนเปล่า
 * คืนเป็น [{ year, count, months: [{ month, count }] }]
 */
export async function periods() {
  const rows = await sql.all(
    `SELECT substr(created_at, 1, 4) AS year,
            substr(created_at, 6, 2) AS month,
            COUNT(*)                 AS count
     FROM cases
     GROUP BY 1, 2
     ORDER BY 1 DESC, 2 DESC`,
  );

  const years = new Map();
  for (const r of rows) {
    if (!years.has(r.year)) years.set(r.year, { year: r.year, count: 0, months: [] });
    const y = years.get(r.year);
    y.count += Number(r.count);
    y.months.push({ month: r.month, count: Number(r.count) });
  }

  return [...years.values()];
}

/** พนักงานที่รับเคสได้ (ยังทำงานอยู่) พร้อมจำนวนเคสที่ถืออยู่ ไว้ให้ dropdown จับคู่ */
export function assignableEmployees() {
  return sql.all(
    /* คืนทุกคนที่ยังทำงานอยู่ (หน้าเข้างาน/ปฏิทิน/ค่าจ้างใช้เป็นตัวกรองย้อนหลังด้วย — สายสำนักงานบางคนเคยมีกะ)
       ส่วน dropdown จับคู่เคส/ลงกะกรองด้วย can_take_cases */
    `SELECT e.employee_id, e.first_name, e.last_name, e.nickname, e.position, e.status,
            e.position = ANY(:field::text[]) AS can_take_cases,
            /* "ถืออยู่กี่เคส" ต้องรวมเคสที่เริ่มให้บริการแล้วด้วย (Codex ข้อ 5 · 8 พ.ย. 2569)
               ของเดิมนับเฉพาะ 'assigned' — คนที่กำลังดูแลอยู่หลายบ้านจึงขึ้นเลขต่ำกว่าจริง
               แล้วคนเลือกจาก popup จับคู่ก็เห็นเขาเหมือนว่าง */
            COUNT(c.case_id) FILTER (WHERE c.status IN ('assigned', 'in_progress')) AS active_cases
     FROM employees e
     LEFT JOIN cases c ON c.assigned_to = e.employee_id
     WHERE e.status IN ('active', 'probation')
       AND e.partner_id IS NULL  -- คนของพาร์ทเนอร์รับงานผ่านการส่งกะให้บริษัทเท่านั้น (partners/)
     GROUP BY e.employee_id
     ORDER BY e.employee_id`,
    { field: FRONT_POSITIONS },
  ).then((rows) => rows.map((r) => ({ ...r, active_cases: Number(r.active_cases) })));
}

// ============================================================================
// รายงานอาการผู้รับบริการ (case_reports) — บันทึกทีละครั้งของเคสหนึ่งใบ
//
// ต่างจาก cases.current_symptoms ที่เป็น "อาการ ณ วันเปิดเคส" ช่องเดียวซึ่งแก้ทับไปเรื่อยๆ
// ตารางนี้เก็บทุกครั้งที่บันทึกไว้ทั้งหมด — ย้อนดูแนวโน้มได้ว่าอาทิตย์ที่แล้วความดันเท่าไหร่
// ============================================================================

// ชื่อคอลัมน์ที่ให้แก้ได้ — ประกาศที่นี่ (ไม่ใช่ยืมจาก schema.js) ตามแบบเดียวกับ COLUMNS ของเคส
// zod ตรวจ "ค่าที่รับได้" ส่วนที่นี่ตัดสิน "คอลัมน์ที่จะเขียนลงตาราง" คนละหน้าที่กัน
/* ช่องกำกับ (ไม่ใช่เนื้อหา) + ทุกช่องเนื้อหาจาก schema — ยกเว้นรูปแผลที่ไม่ได้ลงคอลัมน์เดียว
   (wound_photo เป็น data URL ขาเข้า ต้องแตกเป็น data/mime/size สามคอลัมน์ ดู photoColumns) */
/* ตารางรูปแนบรายงาน + คอลัมน์แบบบันทึกตรวจรักษาของนักกายภาพ — สร้างเองครั้งแรกที่มีคนเปิดรายงาน (IF NOT EXISTS ปลอดภัยรันซ้ำ)
   แบบเดียวกับ ensureFamilyTable · schema.sql มีชุดเดียวกันไว้ให้ npm run migrate */
let reportSchemaReady = null;
export const ensureReportSchema = () =>
  (reportSchemaReady ??= (async () => {
    for (const q of [
      'ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS height_cm DOUBLE PRECISION CHECK (height_cm BETWEEN 30 AND 250)',
      'ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS chief_complaint TEXT',
      'ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS physical_exam TEXT',
      'ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS diagnosis TEXT',
      'ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS treatment_plan TEXT',
      'ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS intervention TEXT',
      'ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS assessment TEXT',
      `CREATE TABLE IF NOT EXISTS case_report_images (
         image_id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
         report_id  INTEGER NOT NULL REFERENCES case_reports (report_id) ON DELETE CASCADE,
         data       BYTEA NOT NULL,
         mime       TEXT NOT NULL,
         size       INTEGER NOT NULL,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
      'CREATE INDEX IF NOT EXISTS idx_case_report_images_report ON case_report_images (report_id)',
    ]) await sql.run(q);
  })().catch((err) => { reportSchemaReady = null; throw err; }));

/** รูปใหม่ที่แนบมา -> ไบนารีพร้อมเก็บ (ตรวจก่อนเขียนอะไรลงฐานข้อมูล รูปเสียใบเดียวต้องไม่ทำให้รายงานค้างครึ่งทาง) */
function decodeAttachments(input) {
  const list = input.attach_images ?? [];
  try {
    return list.map((u) => decodeImage(u));
  } catch (err) {
    throw new ApiError(400, err.message);
  }
}

async function saveImages(tx, reportId, images, removeIds = []) {
  if (removeIds.length) {
    await tx.run('DELETE FROM case_report_images WHERE report_id = :rid AND image_id = ANY(:ids::int[])', { rid: reportId, ids: removeIds });
  }
  if (!images.length) return;
  const { n } = await tx.one('SELECT COUNT(*)::int AS n FROM case_report_images WHERE report_id = :rid', { rid: reportId });
  if (n + images.length > MAX_REPORT_IMAGES) {
    throw new ApiError(400, `แนบรูปได้ไม่เกิน ${MAX_REPORT_IMAGES} รูปต่อรายงาน (มีอยู่ ${n} รูป)`);
  }
  for (const img of images) {
    await tx.run(
      'INSERT INTO case_report_images (report_id, data, mime, size) VALUES (:rid, :data, :mime, :size)',
      { rid: reportId, data: img.data, mime: img.mime, size: img.size },
    );
  }
}

const REPORT_META = ['visit_id', 'report_date', 'report_time', 'shift', 'report_type'];
const REPORT_COLUMNS = [...REPORT_META, ...REPORT_CONTENT_FIELDS.filter((f) => f !== 'wound_photo')];

/**
 * รูปแผล — รับมาเป็น data URL แล้วเก็บเป็นไบนารีในฐานข้อมูล (แบบเดียวกับรูปเช็คอิน/ใบรับรอง)
 * ส่ง wound_photo: null มา = ลบรูปเดิมทิ้ง · ไม่ส่งคีย์นี้มาเลย = ไม่แตะรูปเดิม
 * คืน object ว่างเมื่อไม่ต้องแตะ เพื่อให้ผู้เรียกเอาไป spread รวมกับค่าอื่นได้เลย
 */
function photoColumns(input) {
  if (!('wound_photo' in input)) return {};
  if (!input.wound_photo) return { wound_photo_data: null, wound_photo_mime: null, wound_photo_size: null };

  try {
    const img = decodeImage(input.wound_photo);
    return { wound_photo_data: img.data, wound_photo_mime: img.mime, wound_photo_size: img.size };
  } catch (err) {
    // ไฟล์ไม่ใช่รูป/ใหญ่เกิน = ผู้ส่งแก้เองได้ ต้องได้ข้อความบอก ไม่ใช่ "เกิดข้อผิดพลาดภายในระบบ"
    throw new ApiError(400, err.message);
  }
}

// วันที่ของฐานข้อมูล (โซนไทย) — ใช้เป็นค่าปริยายของ report_date ซึ่ง NOT NULL
// ไม่ให้หน้าเว็บส่งวันนี้มาเอง เพราะนาฬิกาเครื่องพนักงานเชื่อไม่ได้ (เหตุผลเดียวกับเวลาเช็คอิน)
const TODAY_TH = `to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD')`;

/**
 * report_date เป็น NOT NULL — ส่งมาว่างถือว่า "วันนี้" ไม่ใช่ค่าที่ผิด
 * ใช้ร่วมกันทั้งตอนเพิ่มและตอนแก้ ค่าปริยายจึงมาจากที่เดียว
 */
const slot = (c) => (c === 'report_date' ? `COALESCE(:report_date, ${TODAY_TH})` : `:${c}`);

/** ช่องที่เว้นว่างต้องลงเป็น NULL ไม่ใช่ '' — ไม่งั้นหน้าเว็บต้องมาแยกเองว่า "ว่าง" คือแบบไหน */
const blank = (v) => (typeof v === 'string' && v.trim() === '' ? null : v ?? null);

/* กะที่รายงานผูกอยู่ — เอาไปแสดงว่าเป็นบันทึกของนัดวันไหน
   ไม่คิดเลข "ครั้งที่เท่าไหร่" ให้ เพราะระบบไม่ได้ไล่ว่าต้องครบกี่ครั้ง แค่แนบรายงานกับนัดที่ไปทำ */
const REPORT_VISIT = `
  LEFT JOIN case_visits v ON v.visit_id = r.visit_id
`;
/* ไล่ชื่อคอลัมน์เองแทน r.* — r.* จะลากไบนารีรูปแผล (หลักแสนไบต์ต่อใบ) มาทุกแถวที่โหลดรายการ
   ประกอบจาก REPORT_COLUMNS ที่มาจาก schema อยู่แล้ว เพิ่มช่องใหม่จึงไม่ต้องมาต่อรายการที่นี่ซ้ำ */
const REPORT_BASE_COLS = [
  'r.report_id',
  'r.case_id',
  ...REPORT_COLUMNS.map((c) => `r.${c}`),
  'r.wound_photo_mime',
  'r.wound_photo_size',
  '(r.wound_photo_data IS NOT NULL) AS has_wound_photo',
  "(SELECT COALESCE(json_agg(i.image_id ORDER BY i.image_id), '[]'::json) FROM case_report_images i WHERE i.report_id = r.report_id) AS image_ids",
  'r.reported_by',
  'r.reported_by_name',
  /* ตำแหน่งผู้เขียน (11 พ.ย. 2569) — โชว์คู่ชื่อในรายการรายงาน/ตัวเลือกคัดลอก ให้รู้ว่าเป็นบันทึกของ CG/RN/นักกายภาพ
     ตำแหน่งปัจจุบันของพนักงาน (รายงานไม่ได้จดตำแหน่งไว้ตอนเขียน) · พนักงานถูกลบ = null */
  '(SELECT e.position FROM employees e WHERE e.employee_id = r.reported_by) AS reported_by_position',
  'r.created_at',
  'r.updated_at',
].join(', ');

/* รายงานนี้เป็นของนัดครั้งที่เท่าไหร่ของเคส (ผู้ใช้ขอ 27 พ.ย. 2569)
   นับเฉพาะนัดที่ไปจริง (เช็คอินแล้ว) เรียงวัน+เวลา ถึงนัดของรายงานใบนี้ (นับนัดนี้เองด้วยแม้ลงรายงานโดยไม่ได้เช็คอิน)
   + ครั้งที่ใช้ไปก่อนเข้าระบบของแพ็กกายภาพ · นัดที่ไม่ได้ไป (ขาด) ไม่นับ — ไม่งั้นรายงานครั้งแรกที่ไปจริงขึ้นเป็น "ครั้งที่ 2"
   นับใหม่ทุกรอบ (คนละเคส) · visit_total = จำนวนครั้งทั้งแพ็กกายภาพ (× จำนวนแพ็ก) · Homecare = null · นัดยกเลิก/ไม่ผูกนัด = null */
const REPORT_VISIT_NO = `CASE WHEN v.visit_id IS NULL OR v.status = 'cancelled' THEN NULL ELSE
  (SELECT COUNT(*) FROM case_visits o
    WHERE o.case_id = v.case_id AND o.status <> 'cancelled' AND (o.check_in_at IS NOT NULL OR o.visit_id = v.visit_id)
      AND (o.visit_date, COALESCE(o.planned_start, ''), o.visit_id) <= (v.visit_date, COALESCE(v.planned_start, ''), v.visit_id))::int
  + COALESCE((SELECT CASE WHEN vc.physio_package_id IS NOT NULL THEN COALESCE((to_jsonb(vc) ->> 'carried_used')::int, 0) ELSE 0 END
              FROM cases vc WHERE vc.case_id = v.case_id), 0) END AS visit_no`;
const REPORT_VISIT_TOTAL = `(SELECT pp.sessions * COALESCE((to_jsonb(vc) ->> 'pkg_quantity')::int, 1)
  FROM cases vc JOIN physio_packages pp ON pp.physio_package_id = vc.physio_package_id
  WHERE vc.case_id = v.case_id) AS visit_total`;
const REPORT_COLS = [REPORT_BASE_COLS, 'v.visit_date', 'v.planned_start', 'v.planned_end', REPORT_VISIT_NO, REPORT_VISIT_TOTAL].join(', ');

/**
 * รูปแผลเป็นไบนารีหลักแสนไบต์ ส่งกลับไปกับ JSON ทุกครั้งที่โหลดรายการไม่ไหว
 * ตัดออกแล้วบอกแค่ว่ามีรูปไหม — หน้าเว็บไปดึงรูปจริงจาก endpoint รูปทีละใบเอง
 */
const withoutPhotoBytes = (row) => {
  if (!row) return row;
  const { wound_photo_data, ...rest } = row;
  return { ...rest, has_wound_photo: wound_photo_data != null };
};

/**
 * คลังรายงานของเคส — ล่าสุดอยู่บน แบ่งหน้า + กรองตามเดือน/ประเภท
 * (เคสดูแลต่อเนื่องบันทึกวันละหลายครั้ง ดึงทั้งหมดทุกครั้งที่เปิดดูไม่ไหว)
 */
/* ทุกเคสของผู้รับบริการคนเดียวกับเคส :id (เคสแรก + ต่อเคส -R2, -R3 …) — ประวัติการรักษาทั้งหมดของคนนั้น
   เคสที่ยังไม่ผูกแฟ้ม (patient_id ว่าง) เทียบ = NULL ไม่ตรงอะไร จึงเหลือแค่เคสตัวเอง */
const PATIENT_CASES = `
  SELECT c2.case_id FROM cases c2
  WHERE c2.case_id = :id
     OR c2.patient_id = (SELECT c0.patient_id FROM cases c0 WHERE c0.case_id = :id)
`;
const reportScope = (patientWide, alias = 'r.') =>
  patientWide ? `${alias}case_id IN (${PATIENT_CASES})` : `${alias}case_id = :id`;

/**
 * ใบนี้อยู่ในประวัติของผู้รับบริการคนเดียวกับเคส :id ไหม — คืน case_id จริงของใบนั้น (ไม่อยู่ = null)
 * ให้เส้นรูปแนบ/รูปแผลฝั่งพนักงานเปิดรูปของใบที่ลงไว้ในเคสก่อนหน้าของคนเดียวกันได้
 */
export async function reportCaseInPatientScope(caseId, reportId) {
  await ensureReportSchema();
  const row = await sql.one(
    `SELECT r.case_id FROM case_reports r WHERE r.report_id = :rid AND ${reportScope(true)}`,
    { id: caseId, rid: reportId },
  );
  return row?.case_id ?? null;
}

export async function listReports(caseId, { month, type, page = 1, per_page = 20 } = {}, { patientWide = false } = {}) {
  await ensureReportSchema();
  const where = [reportScope(patientWide)];
  const params = { id: caseId };

  if (month) {
    // report_date เก็บเป็นข้อความ 'YYYY-MM-DD' จึงเทียบ prefix ได้ตรงๆ (เกณฑ์เดียวกับตัวกรองช่วงเวลาของเคส)
    where.push('r.report_date LIKE :month');
    params.month = `${month}%`;
  }
  if (type === 'abnormal') where.push("r.report_type <> 'routine'");
  else if (type) {
    where.push('r.report_type = :type');
    params.type = type;
  }

  const clause = `WHERE ${where.join(' AND ')}`;
  const { total } = await sql.one(`SELECT COUNT(*) AS total FROM case_reports r ${clause}`, params);

  const rows = await sql.all(
    `SELECT ${REPORT_COLS} FROM case_reports r ${REPORT_VISIT}
     ${clause}
     /* ในวันเดียวกันเรียงตามเวลาจริงเสมอ — ใบที่ไม่ได้ระบุ "เวลาที่วัด" ใช้เวลาที่กดบันทึกแทน
        (NULLS LAST ทำให้ใบพวกนี้ไปกองท้ายวันทั้งที่อาจเป็นใบล่าสุด แล้วรายการดูเหมือนไม่ได้เรียง)
        created_at เก็บเป็น 'YYYY-MM-DD HH:MM:SS' เวลาไทย จึงตัดเอา 'HH:MM' มาเทียบกับ report_time ได้ตรงๆ */
     ORDER BY r.report_date DESC,
              COALESCE(r.report_time, substr(r.created_at, 12, 5)) DESC,
              r.report_id DESC
     LIMIT :limit OFFSET :offset`,
    { ...params, limit: per_page, offset: (page - 1) * per_page },
  );

  const count = Number(total);
  return { data: rows, page, per_page, total: count, has_more: page * per_page < count };
}

/**
 * เดือนที่มีรายงานอยู่จริง + จำนวนของแต่ละเดือน — ให้หน้าเว็บทำตัวเลือก "ดูย้อนหลังเดือนไหน"
 * นับใบที่ไม่ใช่รอบปกติแยกไว้ด้วย เพื่อให้เห็นตั้งแต่ยังไม่กดว่าเดือนไหนมีเรื่องต้องตามอ่าน
 */
export function reportMonths(caseId, { patientWide = false } = {}) {
  return sql.all(
    `SELECT substr(report_date, 1, 7) AS month,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE report_type <> 'routine')::int AS abnormal
     FROM case_reports
     WHERE ${reportScope(patientWide, '')}
     GROUP BY 1
     ORDER BY 1 DESC`,
    { id: caseId },
  );
}

/** รายงานของกะเดียว — หน้างานวันนี้ของพนักงานเปิดดู/บันทึกจากตรงนี้ */
export async function listReportsForVisit(visitId) {
  await ensureReportSchema();
  return sql.all(
    `SELECT ${REPORT_COLS} FROM case_reports r ${REPORT_VISIT}
     WHERE r.visit_id = :id
     ORDER BY r.report_id DESC`,
    { id: visitId },
  );
}

/**
 * รายงานใบเดียว — กรองด้วย case_id ด้วยเสมอ ใบของเคสอื่นต้องไม่หลุดออกทาง path ของเคสนี้
 *
 * ไล่ชื่อคอลัมน์แทน `SELECT *` ด้วยเหตุผลเดียวกับตอนโหลดรายการ: `*` ลากไบนารีรูปแผล
 * (หลักแสนไบต์) ออกจากฐานข้อมูลมาทุกครั้งที่กด "แก้รายงาน" ทั้งที่ไม่มีใครใช้ค่านั้นเลย
 * สิ่งที่ผู้เรียกต้องรู้คือ "ใบนี้มีรูปอยู่ไหม" ซึ่ง has_wound_photo ตอบได้เท่ากัน
 */
export async function findReport(caseId, reportId) {
  await ensureReportSchema();
  return sql.one(
    `SELECT ${REPORT_BASE_COLS} FROM case_reports r WHERE r.report_id = :rid AND r.case_id = :cid`,
    { rid: reportId, cid: caseId },
  );
}

/**
 * บันทึกรายงานใหม่ — ผู้บันทึกมาจาก session (req.user) ไม่รับจาก body
 * เก็บชื่อ ณ ตอนนั้นคู่กับรหัส เพราะคนบันทึกอาจเปลี่ยนชื่อ/ลาออกทีหลัง แต่บันทึกต้องยังอ่านออก
 */
/* คอลัมน์กันรายงานซ้ำ — สร้างแบบขี้เกียจเหมือนตารางอื่นที่เพิ่มทีหลัง
   deploy ที่ยังไม่ได้รัน migrate ต้องไม่ล้มตอนบันทึกรายงาน (Codex ข้อ 6 · 8 พ.ย. 2569) */
let reportIdemReady = null;
const ensureReportIdempotency = () =>
  /* แยกเป็นสองคำสั่ง (ตรวจ 13 พ.ย. 2569) — db/index.js ข้าม DDL ที่มีอยู่แล้วได้เฉพาะสตริงคำสั่งเดียว
     เดิมรวมกันในสตริงเดียว จึง ALTER จริงทุก cold start = ขอล็อกทั้งตาราง case_reports ทุกครั้งที่ instance ใหม่
     บันทึกรายงานใบแรก แล้วคำขออ่าน/เขียนรายงานอื่นต้องรอคิวตามหลัง */
  (reportIdemReady ??= sql
    .run('ALTER TABLE case_reports ADD COLUMN IF NOT EXISTS request_id UUID')
    .then(() => sql.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_case_reports_request
         ON case_reports (request_id) WHERE request_id IS NOT NULL`,
    ))
    .catch((err) => { reportIdemReady = null; throw err; }));

export async function addReport(caseId, input, actor) {
  await ensureReportSchema();
  await ensureReportIdempotency();
  const attachments = decodeAttachments(input);

  /* คำขอเดิมที่ส่งซ้ำ (เน็ต timeout แล้วกดใหม่) — คืนใบเดิม ไม่สร้างใบที่สอง
     หนึ่งกะมีรายงานหลายใบได้โดยตั้งใจ จึงกันซ้ำที่รหัสคำขอ ไม่ใช่ที่ visit_id
     (Codex ข้อ 6 · 8 พ.ย. 2569) */
  if (input.request_id) {
    const prior = await sql.one(
      `SELECT report_id FROM case_reports WHERE case_id = :case_id AND request_id = :rid`,
      { case_id: caseId, rid: input.request_id },
    );
    if (prior) return findReport(caseId, prior.report_id);
  }
  const photo = photoColumns(input);
  const columns = [...REPORT_COLUMNS, ...Object.keys(photo)];

  const values = {
    case_id: caseId,
    reported_by: actor?.employee_id ?? null,
    reported_by_name: actor?.name ?? null,
    request_id: input.request_id ?? null,
    ...photo,
  };
  for (const c of REPORT_COLUMNS) values[c] = blank(input[c]);

  let created;
  try {
    created = await transaction(async (tx) => {
      const row = await tx.one(
        `INSERT INTO case_reports (case_id, reported_by, reported_by_name, request_id, ${columns.join(', ')})
         VALUES (:case_id, :reported_by, :reported_by_name, :request_id, ${columns.map(slot).join(', ')})
         RETURNING report_id`,
        values,
      );
      await saveImages(tx, row.report_id, attachments);
      return row;
    });
  } catch (err) {
    /* สองคำขอเดียวกันมาพร้อมกันจริง ๆ — ตัวที่แพ้ชน unique index แล้วคืนใบของตัวที่ชนะ */
    if (err?.code === '23505' && input.request_id) {
      const prior = await sql.one(
        `SELECT report_id FROM case_reports WHERE case_id = :case_id AND request_id = :rid`,
        { case_id: caseId, rid: input.request_id },
      );
      if (prior) return findReport(caseId, prior.report_id);
    }
    throw err;
  }
  return findReport(caseId, created.report_id);
}

/**
 * แก้รายงาน — เขียนเฉพาะช่องที่ส่งมา (ช่องที่ไม่ส่งมาคงของเดิมไว้)
 * report_date ล้างเป็นค่าว่างไม่ได้ (NOT NULL) — ส่ง null มาถือว่า "ใช้วันนี้"
 * ไม่แตะ reported_by: เจ้าของบันทึกคือคนที่เขียนครั้งแรก การแก้ไม่ใช่การเปลี่ยนผู้บันทึก
 */
export async function updateReport(caseId, reportId, input) {
  await ensureReportSchema();
  const attachments = decodeAttachments(input);
  const removeIds = input.remove_image_ids ?? [];
  const photo = photoColumns(input);
  const fields = [...REPORT_COLUMNS.filter((c) => c in input), ...Object.keys(photo)];
  if (fields.length === 0 && attachments.length === 0 && removeIds.length === 0) return findReport(caseId, reportId);

  const values = { cid: caseId, rid: reportId, ...photo };
  for (const c of REPORT_COLUMNS) if (c in input) values[c] = blank(input[c]);

  const set = [...fields.map((c) => `${c} = ${slot(c)}`)];

  await transaction(async (tx) => {
    // แก้แค่รูปก็ต้องขยับเวลา "แก้ล่าสุด" — ไม่มีช่องอื่นให้ SET จึงใช้ updated_at ตัวเดียว
    const row = await tx.one(
      `UPDATE case_reports SET ${[...set, `updated_at = ${NOW}`].join(', ')}
       WHERE report_id = :rid AND case_id = :cid
       RETURNING report_id`,
      values,
    );
    if (row) await saveImages(tx, reportId, attachments, removeIds);
  });
  return findReport(caseId, reportId);
}

/** รูปแนบของรายงาน — กรองด้วย case_id เสมอ รูปของเคสอื่นต้องไม่หลุดออกทาง path ของเคสนี้ */
export async function findReportImage(caseId, reportId, imageId) {
  await ensureReportSchema();
  return sql.one(
    `SELECT i.data, i.mime FROM case_report_images i
     JOIN case_reports r ON r.report_id = i.report_id
     WHERE i.image_id = :iid AND i.report_id = :rid AND r.case_id = :cid`,
    { iid: imageId, rid: reportId, cid: caseId },
  );
}

/** รูปแผลของรายงาน — ส่งเป็นไฟล์ผ่าน endpoint แยก ไม่ยัดกลับไปใน JSON */
export const findReportPhoto = (reportId, caseId = null) =>
  sql.one(
    `SELECT wound_photo_data AS data, wound_photo_mime AS mime
     FROM case_reports
     WHERE report_id = :id AND wound_photo_data IS NOT NULL
       AND (:case_id::text IS NULL OR case_id = :case_id)`,
    { id: reportId, case_id: caseId },
  );

/** ลบรายงาน — คืน false ถ้าไม่มีใบนี้ในเคสนี้ (ให้ route ตอบ 404 แทนที่จะเงียบ) */
export async function removeReport(caseId, reportId) {
  const deleted = await sql.run(
    'DELETE FROM case_reports WHERE report_id = :rid AND case_id = :cid',
    { rid: reportId, cid: caseId },
  );
  return deleted > 0;
}
