import { Router } from 'express';
import { z } from 'zod';
import * as cases from '../cases/repo.js';
import {
  calendarQuerySchema,
  createReportSchema,
  updateReportSchema,
  reportQuerySchema,
} from '../cases/schema.js';
// กติกา "แก้แล้วต้องไม่เหลือใบเปล่า" ใช้ตัวเดียวกับฝั่งหลังบ้าน — เขียนแยกสองที่แล้ววันหนึ่งมันจะไม่ตรงกัน
import { editReport, ensureVisitInCase } from '../cases/routes.js';
import { decodeImage, imageSchema } from '../employees/schema.js';
import { distanceMeters, DEFAULT_GEOFENCE_M } from '../lib/geo.js';
import * as payroll from '../payroll/repo.js';
import { checkInSchema, checkOutSchema, attendanceQuerySchema } from './schema.js';
import { ApiError, asyncRoute, notFound } from '../lib/errors.js';
import * as family from '../lib/family.js';
import { THERAPY_POSITIONS } from '../employees/schema.js';
import { sql } from '../db/index.js';
import { notifySafely, onVisitAttendance } from '../notify/caseEvents.js';
import * as inbox from '../notify/staffInbox.js';
import * as webPush from '../notify/webPush.js';
import * as proposals from '../cases/proposals.js';

/**
 * ส่วนของ "พนักงานภาคสนาม" (field) — เห็น/แตะได้เฉพาะกะของตัวเอง
 *
 * ทุกเส้นกรองด้วย req.user.employee_id เสมอ (จาก session ไม่รับจาก query) — field จึงดู/เช็คอินของคนอื่นไม่ได้
 * ใช้ requireAuth อย่างเดียว (ไม่ requireAdmin) เพราะเป็นข้อมูลของผู้เรียกเอง (admin เรียกก็เห็นเฉพาะที่ตัวเองถือ)
 */
export const myRouter = Router();

/**
 * ตัวเลขการเงินทั้งหมดออกก่อนส่งให้พนักงานภาคสนาม
 *
 * เดิมตัดแค่ fee ช่องเดียว แต่ SELECT ของเคสพ่วงมาอีกหลายตัว: ยอดเหมาค่าจ้างของเคส (staff_pay)
 * ค่าจ้างตามเรท/แพ็คเกจ และ "ราคาขายลูกค้า" (rate_customer_price / physio_original_price)
 * พนักงานภาคสนามจึงเห็นทั้งต้นทุนและราคาขายของทุกเคสที่ตัวเองเข้าถึงได้ ผ่าน /api/my/cases
 *
 * ใช้รายชื่อเดียวกับฝั่ง admin ไม่ได้ เพราะฝั่งนั้นซ่อนจาก HR คนละชุดกัน — ฝั่งนี้ตัดหมดทุกตัว
 * (ค่าตอบแทนของตัวเองดูได้ที่ /my/attendance/report กับ /my/payslips ซึ่งกรองด้วย session อยู่แล้ว)
 */
const MONEY_FIELDS = [
  'fee',
  'staff_pay',
  'rate_staff_pay',
  'rate_customer_price',
  'physio_staff_pay',
  'physio_original_price',
  // ราคาบริการ ณ ตอนเปิดเคส (snapshot ราคาเต็ม/ราคาลูกค้า) — มาจาก c.* เหมือนกัน
  'service_list_price_snapshot',
  'service_customer_price_snapshot',
];

function stripFinancial(row) {
  if (!row) return row;
  const shown = { ...row };
  for (const f of MONEY_FIELDS) delete shown[f];
  /* อุปกรณ์เสริม/หัตถการ: พนักงานต้องรู้ว่ามีอะไรบ้าง (ต้องเตรียม/ใช้งาน) แต่ไม่ต้องรู้ราคาขาย */
  if (Array.isArray(shown.addons)) {
    shown.addons = shown.addons.map(({ unit_price, ...rest }) => rest);
  }
  /* แพ็กกายภาพเสริมที่พ่วงมากับเคส Homecare (SELECT_CASE) — มีราคาแพ็ก (fee) อยู่ข้างใน
     MONEY_FIELDS ตัดได้แค่ช่องระดับบน จึงต้องตัดในรายการด้วย (ตรวจ 10 พ.ย. 2569: เดิมราคาแพ็กหลุดถึงพนักงานภาคสนาม) */
  for (const key of ['physio_addons', 'bundled_physio']) {
    if (Array.isArray(shown[key])) shown[key] = shown[key].map(({ fee, ...rest }) => rest);
  }
  return shown;
}

/**
 * กะของคนอื่นในเคสเดียวกัน — เห็นได้ว่าใครเข้ากะไหน (ต้องรู้เพื่อส่งเวร) แต่ไม่เห็นผลอนุมัติค่าจ้าง
 * เหตุผลที่ไม่จ่าย เวลามาสาย หรือระยะ/ธงนอกพื้นที่ของเพื่อนร่วมงาน — เรื่องพวกนี้เป็นของคนนั้นกับหัวหน้า
 * กะของตัวเองคงไว้ครบ (หน้าการมาทำงานของตัวเองใช้อยู่)
 */
const PRIVATE_VISIT_FIELDS = [
  'pay_status',
  'pay_note',
  'approved_by_name',
  'check_in_late_minutes',
  'check_in_distance_m',
  'location_flagged',
  'location_note',
  'off_schedule',
];

function forViewer(visit, me) {
  if (visit.assigned_to === me) return visit;
  const shown = { ...visit };
  for (const f of PRIVATE_VISIT_FIELDS) delete shown[f];
  return shown;
}

// เคสที่จบแล้ว เช็คอินไม่ได้
const CLOSED_CASE = ['closed', 'cancelled'];

// วันปัจจุบันโซนไทย 'YYYY-MM-DD'
const todayTH = () => new Date(Date.now() + 7 * 3.6e6).toISOString().slice(0, 10);

/** รูปไม่ถูกต้อง = ความผิดของผู้ส่ง (400) ไม่ใช่ระบบพัง (500) */
function toImage(dataUrl) {
  if (!dataUrl) return null;
  try {
    return decodeImage(dataUrl);
  } catch (err) {
    throw new ApiError(400, err.message);
  }
}

/** โหลดกะจาก :id แล้วยืนยันว่าเป็นกะของผู้เรียก — ไม่ใช่ก็คืน null (route ตอบ 404 เหมือนไม่มี ไม่บอกใบ้) */
async function myVisit(req) {
  const visit = await cases.findVisit(Number(req.params.id));
  if (!visit || visit.assigned_to !== req.user.employee_id) return null;
  /* พนักงานพาร์ทเนอร์: กะเก่าเกินหน้าต่าง (วันกะ + 3 วัน) = ไม่ใช่ของเขาแล้ว (ตรวจ 23 พ.ย. 2569)
     เดิมเส้นนี้ไม่มีหน้าต่าง — อ่าน/เขียนรายงาน และเช็คอินกะที่พลาดไปหลายสัปดาห์ให้กลายเป็นกะที่ต้องจ่ายได้ */
  if (req.user.partner_id) {
    const cutoff = new Date(Date.now() + 7 * 3.6e6 - cases.PARTNER_ACCESS_WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
    if (visit.visit_date < cutoff) return null;
  }
  return visit;
}

// ---------- เคสของฉัน (อ่านอย่างเดียว) ----------

/** เคสทั้งหมดที่ฉันรับผิดชอบ (assigned_to = ฉัน) — ใหม่ไปเก่า */
myRouter.get(
  '/cases',
  asyncRoute(async (req, res) => {
    const rows = await cases.listForEmployee(req.user.employee_id);
    res.json(rows.map(stripFinancial));
  }),
);

/**
 * รายละเอียดเคสของฉัน — ต้องเป็นเคสที่ฉันรับเท่านั้น ไม่งั้น 404
 * ตอบ "ไม่พบ" เหมือนกันทั้งกรณีไม่มีเคสและเป็นเคสคนอื่น — ไม่บอกใบ้ว่ามีเคสรหัสนี้อยู่จริง
 */
myRouter.get(
  '/cases/:id',
  asyncRoute(async (req, res, next) => {
    const caseRow = await cases.findById(req.params.id);
    if (!caseRow || !(await cases.hasFieldAccess(req.user.employee_id, req.params.id))) {
      return next(notFound('ไม่พบเคสนี้ หรือไม่ใช่เคสที่คุณรับผิดชอบ'));
    }
    let visits = await cases.listVisits(req.params.id);
    /* พนักงานพาร์ทเนอร์ (ไปรายครั้ง) ไม่เห็นตารางนัดทั้งเคส — ได้เฉพาะกะของตัวเอง (ใช้ลงรายงานย้อนหลัง)
       หน้าเคสของพาร์ทเนอร์ไม่มีส่วน "รายละเอียดการให้บริการ" และ "ตารางนัด" (ผู้ใช้ขอ 21 พ.ย. 2569) */
    if (req.user.partner_id) visits = visits.filter((v) => v.assigned_to === req.user.employee_id);
    // เสนอเวลาที่สะดวกได้ไหม (นักกายภาพที่อยู่กับเคสนี้ · เคสยังไม่จบ — cases/proposals.js)
    const canProposeHere = (await proposals.proposableCases(req.user, req.params.id)).length > 0;
    res.json({ ...stripFinancial(caseRow), can_propose: canProposeHere, visits: visits.map((v) => forViewer(v, req.user.employee_id)) });
  }),
);

// ---------- ตารางงาน ----------

/**
 * ตารางงานของฉันวันนี้ (กะทั้งหมด พร้อมสถานะเช็คอิน) — หน้าหลักของพนักงานภาคสนาม
 *
 * carryOpen: เวรกลางคืนที่ยังไม่เช็คเอาท์ต้องอยู่ต่อหลังเที่ยงคืน ไม่งั้นพนักงานกดออกเองไม่ได้
 * แล้วกะนั้นหายจากชั่วโมง/จำนวนกะในสรุปค่าตอบแทน (ดู visitsForEmployeeOn)
 */
myRouter.get(
  '/today',
  asyncRoute(async (req, res) => {
    res.json(await cases.visitsForEmployeeOn(req.user.employee_id, todayTH(), { carryOpen: true }));
  }),
);

/**
 * ตารางงานรายเดือนของฉัน — บังคับดูของตัวเองเท่านั้น (employee_id จาก session ไม่รับจาก query)
 * ข้อมูลปฏิทินไม่มี fee อยู่แล้ว (ดู cases.calendar) จึงไม่ต้องกรองการเงินเพิ่ม
 */
myRouter.get(
  '/calendar',
  asyncRoute(async (req, res) => {
    const { year, month } = calendarQuerySchema.parse({ year: req.query.year, month: req.query.month });
    res.json(await cases.calendar({ year, month, employee_id: req.user.employee_id }));
  }),
);

/**
 * สรุปค่าตอบแทนของฉัน (รายเดือน) — ต้องมาก่อน '/attendance' ไม่ให้ path ชนกัน
 * ใช้ตัวคำนวณเดียวกับหน้า payroll ของ admin แต่บังคับกรองด้วย employee_id จาก session
 *
 * ชั่วโมง/กะ มาจากกะที่เช็คอินในเดือนนั้น ส่วนเงินมาจากค่าจ้างที่ถูกปล่อยในเดือนนั้น
 * (คนละฐานกันตั้งแต่ค่าจ้างเป็นก้อนต่อเคส — ดู attendanceReport) ส่งรายการเคสไปด้วยให้กางดูที่มาได้
 * ยังไม่มีข้อมูลในเดือนนั้น = ไม่มีแถวกลับมา ตอบเป็นศูนย์แทน null ให้หน้าเว็บแสดงได้เลย
 */
myRouter.get(
  '/attendance/report',
  asyncRoute(async (req, res) => {
    notPartnerStaff(req);
    const { month } = attendanceQuerySchema.parse({ month: req.query.month || undefined });
    const ym = month ?? todayTH().slice(0, 7);
    const me = req.user.employee_id;

    const [[row], paidCases, openCases] = await Promise.all([
      cases.attendanceReport(ym, me),
      cases.payoutCases(ym, me),
      cases.openCaseCount(me),
    ]);

    res.json({
      ...(row ?? {
        employee_id: me,
        employee_name: req.user.name,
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
      }),
      cases: paidCases,
      open_cases: openCases,
    });
  }),
);

/**
 * สลิปของฉัน — เฉพาะรอบที่จ่ายจริงแล้วเท่านั้น
 * รอบที่ยังเป็นร่างคือตัวเลขที่ผู้จัดการยังปรับได้ ให้พนักงานเห็นก่อนจะกลายเป็นการสัญญาเงินที่ยังไม่แน่
 */
myRouter.get(
  '/payslips',
  asyncRoute(async (req, res) => {
    notPartnerStaff(req);
    res.json(await payroll.payslipsFor(req.user.employee_id));
  }),
);

/**
 * แถวประวัติการมาทำงาน — ส่งเฉพาะที่หน้าประวัติใช้ (วัน เวลา สถานะ ค่าจ้าง ชื่อผู้รับบริการ บริการ)
 *
 * เดิมส่งแถว MY_VISIT ทั้งแถว ซึ่งมีที่อยู่ เบอร์โทร ประวัติการรักษา อาการ แพ้ยา ของผู้รับบริการติดมาด้วย
 * และเลือกเดือนย้อนหลังได้ไม่จำกัด — เท่ากับเปิดข้อมูลสุขภาพของทุกคนที่เคยดูแลโดยไม่ผ่านกรอบ 30 วัน
 * ของ hasFieldAccess (ตรวจรอบ 6 พ.ย. 2569) · หน้ารายละเอียดเคสยังเปิดได้ตามกรอบเวลาปกติ
 */
const ATTENDANCE_FIELDS = [
  'visit_id', 'case_id', 'visit_date', 'visit_status', 'state', 'planned_start', 'planned_end',
  'check_in_at', 'check_out_at', 'worked_minutes', 'check_in_late_minutes', 'off_schedule',
  'location_flagged', 'location_note', 'pay_status', 'pay_note',
  'client_name', 'case_type', 'service_kind', 'format_name', 'grade_name',
  'physio_package_id', 'physio_package_name', 'physio_sessions',
];
const attendanceRow = (v) => Object.fromEntries(ATTENDANCE_FIELDS.filter((f) => f in v).map((f) => [f, v[f]]));

/** ประวัติการมาทำงานของฉัน (รายเดือน) — ไม่ส่ง month = เดือนปัจจุบัน */
myRouter.get(
  '/attendance',
  asyncRoute(async (req, res) => {
    const { month } = attendanceQuerySchema.parse({ month: req.query.month || undefined });
    const rows = await cases.attendanceForEmployee(req.user.employee_id, month ?? todayTH().slice(0, 7));
    res.json(rows.map(attendanceRow));
  }),
);

// ---------- เช็คอิน / เช็คเอาท์ ----------

/** นาทีระหว่างเวลานัดกับเวลาที่เช็คอินจริง ('HH:MM' ทั้งคู่) — ติดลบ = มาก่อนเวลา */
const minutesBetween = (from, to) => {
  const [fh, fm] = from.split(':').map(Number);
  const [th, tm] = to.split(':').map(Number);
  return th * 60 + tm - (fh * 60 + fm);
};

/**
 * ตรวจตำแหน่งตอนเข้า/ออกกะ — ขึ้นธงให้ admin ตรวจ ไม่บล็อก (GPS คลาดได้จริง ห้ามทำให้พนักงานลงเวลาไม่ได้)
 *
 * ของเดิมผ่านเงียบสองกรณีที่ไม่ควรผ่าน:
 *  - เคสที่ยังไม่ตั้งพิกัด: ไม่มีอะไรให้เทียบ แต่ไม่ขึ้นธง ทุกการเช็คอินของเคสนั้นจึงดู "ตรวจแล้ว" หมด
 *  - GPS คลาดกว้างกว่ารัศมี (เช่น ±1,500 ม. กับรัศมี 200 ม.): จุดกลางบังเอิญตกในรัศมีก็ผ่าน ทั้งที่จริงอยู่ที่ไหนก็ได้
 * คืน { distance, flagged, note } — note เป็นข้อความสั้นอ่านออก ไว้บอกว่าธงขึ้นเพราะอะไร
 */
function assessLocation(input, visit) {
  if (input.lat == null || input.lng == null) return { distance: null, flagged: true, note: 'ไม่ได้ส่งตำแหน่ง' };
  if (visit.case_geo_lat == null || visit.case_geo_lng == null) {
    return { distance: null, flagged: true, note: 'เคสยังไม่ตั้งพิกัด' };
  }
  const radius = visit.case_radius ?? DEFAULT_GEOFENCE_M;
  const distance = distanceMeters(input.lat, input.lng, visit.case_geo_lat, visit.case_geo_lng);
  if (distance > radius) return { distance, flagged: true, note: `ห่าง ${distance.toLocaleString('th-TH')} ม.` };
  if (input.accuracy != null && input.accuracy > radius) {
    return { distance, flagged: true, note: `GPS คลาด ±${Math.round(input.accuracy).toLocaleString('th-TH')} ม.` };
  }
  return { distance, flagged: false, note: null };
}

/**
 * เช็คอินกะ — เวลาใช้ now() ของ server (กันปลอมเวลา)
 * geofence: เกินรัศมี/ไม่มีพิกัด = flag ให้ admin ตรวจ ไม่บล็อกการเช็คอิน (GPS คลาดได้)
 * วันนัด: กะในอนาคตกดไม่ได้ · กะของวันที่ผ่านมาแล้วกดได้แต่ติดธง "นอกวันนัด" ให้ admin ตรวจ
 */
myRouter.post(
  '/visits/:id/check-in',
  asyncRoute(async (req, res, next) => {
    const visit = await myVisit(req);
    if (!visit) return next(notFound('ไม่พบกะนี้ หรือไม่ใช่กะที่คุณรับผิดชอบ'));
    if (CLOSED_CASE.includes(visit.case_status)) throw new ApiError(409, 'เคสนี้จบไปแล้ว เช็คอินไม่ได้');
    if (visit.visit_status === 'cancelled') throw new ApiError(409, 'กะนี้ถูกยกเลิกแล้ว เช็คอินไม่ได้');
    if (visit.check_in_at) throw new ApiError(409, 'คุณเช็คอินกะนี้ไปแล้ว');

    // เทียบกับนาฬิกาของฐานข้อมูล = ตัวเดียวกับที่จะถูกบันทึกเป็น check_in_at
    const now = await cases.serverNowTH();
    if (visit.visit_date > now.date) {
      throw new ApiError(409, 'ยังไม่ถึงวันนัดของกะนี้ — เช็คอินได้ตั้งแต่วันที่นัดไว้');
    }

    /* กะที่นัดเวลาไว้ เทียบเป็นวัน-เวลาเต็ม ไม่ใช่แค่วันที่ (ตรวจ 13 พ.ย. 2569)
       เดิมเทียบแค่ visit_date กับวันนี้ — กะ 23:30 ที่มาถึง 00:10 ของวันถัดไป (สาย 40 นาที)
       กลายเป็น "นอกวันนัด" และไม่มีตัวเลขสาย ทั้งที่เป็นกะดึกที่มาสายนิดเดียว
       ข้ามเที่ยงคืนไม่เกิน 12 ชม. นับเป็นสายตามจริง · เกินกว่านั้นยังเป็นนอกวันนัดเหมือนเดิม */
    const minutesFromPlan = visit.planned_start
      ? (Date.parse(`${now.date}T${now.time}:00Z`) - Date.parse(`${visit.visit_date}T${visit.planned_start}:00Z`)) / 60000
      : null;
    const lateOvernight =
      visit.visit_date < now.date && minutesFromPlan != null && minutesFromPlan >= 0 && minutesFromPlan <= 12 * 60;
    const offSchedule = visit.visit_date !== now.date && !lateOvernight;
    // สายเทียบได้เฉพาะกะที่ระบุเวลานัดและเช็คอินในวันนัดจริง (หรือกะดึกที่สายข้ามเที่ยงคืน)
    // กะที่กดย้อนวันจะได้ตัวเลข "สาย" เป็นพันนาทีซึ่งไม่มีความหมาย ใช้ธงนอกวันนัดแทน
    const lateMinutes =
      visit.planned_start && !offSchedule
        ? Math.max(0, lateOvernight ? Math.round(minutesFromPlan) : minutesBetween(visit.planned_start, now.time))
        : null;

    const input = checkInSchema.parse(req.body ?? {});
    const photo = toImage(input.photo);

    const { distance, flagged, note } = assessLocation(input, visit);

    const result = await cases.checkInVisit(visit.visit_id, {
      employee_id: req.user.employee_id,
      lat: input.lat ?? null,
      lng: input.lng ?? null,
      accuracy: input.accuracy ?? null,
      distance,
      flagged,
      note: note && `เข้า: ${note}`,
      photo,
      late_minutes: lateMinutes,
      off_schedule: offSchedule,
    });
    if (!result) throw new ApiError(409, 'คุณเช็คอินกะนี้ไปแล้ว'); // แข่งกดพร้อมกัน
    /* เช็คอินย้อนวัน (กะของเมื่อวานที่มากดวันนี้) ไม่แจ้งญาติว่า "มาถึงแล้ว" — ไม่มีใครมาถึงจริงตอนนี้
       ข้อความจะทำให้ญาติเข้าใจผิดว่ามีคนอยู่ที่บ้าน (ตรวจรอบ 6 พ.ย. 2569) · admin ยังเห็นธงนอกวันนัด */
    if (!offSchedule) await notifySafely('check-in', () => onVisitAttendance(visit.visit_id, 'checkin'));
    res.json(result);
  }),
);

/** เช็คเอาท์กะ — ต้องเช็คอินแล้วและยังไม่เคยออก */
myRouter.post(
  '/visits/:id/check-out',
  asyncRoute(async (req, res, next) => {
    const visit = await myVisit(req);
    if (!visit) return next(notFound('ไม่พบกะนี้ หรือไม่ใช่กะที่คุณรับผิดชอบ'));
    if (!visit.check_in_at) throw new ApiError(409, 'ยังไม่ได้เช็คอินกะนี้');
    if (visit.check_out_at) throw new ApiError(409, 'คุณเช็คเอาท์กะนี้ไปแล้ว');

    /* กะที่เปิดค้างนานเกินกว่าที่หน้า "งานวันนี้" ยังแสดง — กดออกเองตอนนี้จะได้ชั่วโมงทำงานหลักร้อย
       ไหลเข้าค่าตอบแทนทันที ต้องให้ผู้จัดการแก้เวลาออกให้ (ของเดิมกันแค่ที่หน้าเว็บ เรียก API ตรงก็ผ่าน) */
    // เพดานตามความยาวกะที่นัดไว้ — กะ 24 ชม. ส่งเวรช้าไปบ้างยังกดออกเองได้ (ดู checkOutLimitHours · 11 พ.ย. 2569)
    const openHours = (Date.now() - new Date(visit.check_in_at).getTime()) / 3.6e6;
    const limit = cases.checkOutLimitHours(visit);
    if (openHours > limit) {
      throw new ApiError(
        409,
        `กะนี้เช็คอินไว้เกิน ${Math.round(limit)} ชั่วโมงแล้ว — แจ้งผู้จัดการให้แก้เวลาออกให้แทน`,
      );
    }

    const input = checkOutSchema.parse(req.body ?? {});
    const out = assessLocation(input, visit);
    const result = await cases.checkOutVisit(visit.visit_id, {
      lat: input.lat ?? null,
      lng: input.lng ?? null,
      accuracy: input.accuracy ?? null,
      distance: out.distance,
      flagged: out.flagged,
      note: out.note && `ออก: ${out.note}`,
    });
    if (!result) throw new ApiError(409, 'เช็คเอาท์ไม่สำเร็จ');
    if (!visit.off_schedule) await notifySafely('check-out', () => onVisitAttendance(visit.visit_id, 'checkout'));
    res.json(result);
  }),
);

// ---------- รายงานอาการผู้รับบริการ (เคสของฉัน) ----------

/**
 * เคสที่ผู้เรียกเข้าถึงได้จริง (เป็นหัวหน้าเคส อยู่ในทีม หรือมีกะในเคสภายใน 30 วัน) — ไม่ใช่ก็คืน null
 * เกณฑ์เดียวกับ GET /my/cases/:id และแชทญาติ (hasFieldAccess ใน cases/repo.js ใช้ค่ากลางตัวเดียว)
 *
 * หน้าต่าง 30 วันสำคัญกับสองเส้นข้างล่างนี้เป็นพิเศษ: รายงานอาการทุกใบของเคสและรูปแผล
 * เป็นบันทึกทางการแพทย์ที่เขียนเพิ่มเรื่อย ๆ — ถ้าไม่กั้น ผู้ดูแลที่ไปแทนเวรกะเดียวเมื่อหลายเดือนก่อน
 * จะยังอ่านใบที่เขียนหลังเขาออกไปแล้วได้ตลอดกาล (PDPA)
 */
async function myCaseRow(req) {
  const caseRow = await cases.findById(req.params.id);
  if (!caseRow || !(await cases.hasFieldAccess(req.user.employee_id, req.params.id))) return null;
  return caseRow;
}

/** รายงานอาการทั้งหมดของเคส — พนักงานที่เข้าเคสได้เห็นของทุกคน (ผลัดกันเข้าเวรต้องอ่านของกะก่อนหน้า) */
myRouter.get(
  '/cases/:id/reports',
  asyncRoute(async (req, res, next) => {
    if (!(await myCaseRow(req))) return next(notFound('ไม่พบเคสนี้ หรือไม่ใช่เคสที่คุณรับผิดชอบ'));

    const query = reportQuerySchema.parse(req.query);
    const [pageData, months] = await Promise.all([
      cases.listReports(req.params.id, query),
      cases.reportMonths(req.params.id),
    ]);
    res.json({ ...pageData, months });
  }),
);

/**
 * ประวัติการรักษาของผู้รับบริการคนนี้ทั้งหมด — รายงานทุกใบจากทุกเคสของคนเดียวกัน (เคสแรก + ต่อเคส)
 * ไม่ว่าใครเป็นคนลง · ใช้ตาราง case_reports ชุดเดียวกับหลังบ้าน
 * สิทธิ์ตัดสินที่เคสปัจจุบัน (myCaseRow) — คนที่ยังดูแลคนนี้อยู่ต้องรู้ว่ารอบก่อนๆ เจออะไรมาบ้าง
 * พ้นสิทธิ์เคสปัจจุบันเมื่อไหร่ ประวัติทั้งชุดก็ปิดไปพร้อมกัน (หน้าต่าง 30 วันเดิม)
 */
myRouter.get(
  '/cases/:id/patient-reports',
  asyncRoute(async (req, res, next) => {
    if (!(await myCaseRow(req))) return next(notFound('ไม่พบเคสนี้ หรือไม่ใช่เคสที่คุณรับผิดชอบ'));

    const query = reportQuerySchema.parse(req.query);
    /* พนักงานพาร์ทเนอร์ (ไปรายครั้ง · ผู้ใช้เลือก 21 พ.ย. 2569) เห็นประวัติเฉพาะเคสนี้ ไม่รวมเคสอื่นของผู้รับบริการคนเดียวกัน */
    const patientWide = !req.user.partner_id;
    const [pageData, months] = await Promise.all([
      cases.listReports(req.params.id, query, { patientWide }),
      cases.reportMonths(req.params.id, { patientWide }),
    ]);
    res.json({ ...pageData, months });
  }),
);

/* ไม่มีเส้น "สร้างรายงานที่ระดับเคส" สำหรับพนักงานภาคสนามโดยตั้งใจ
   รายงานของพนักงานต้องผูกกับกะที่ไปทำจริงเสมอ จึงบันทึกได้จากหน้างานวันนี้ทางเดียว
   (POST /my/visits/:id/reports ด้านล่าง) — ที่นี่เหลือไว้แค่อ่านย้อนหลังกับแก้ใบของตัวเอง
   ฝั่งหลังบ้านยังสร้างที่ระดับเคสได้ สำหรับรายงานที่ไม่ได้เกิดจากการไปเยี่ยม เช่น พยาบาลโทรติดตามอาการ */

/**
 * ลงรายงานย้อนหลังจากหน้าเคส — ต้องระบุกะของตัวเองในเคสนี้ (visit_id) ที่ถึงวันแล้ว
 * ยังยึดหลักเดิม "รายงานต้องผูกกับกะที่ไปทำจริง" · กะ/เคสตรวจจากฐานข้อมูล ไม่เชื่อ body (ลงให้กะคนอื่นไม่ได้)
 * ไม่ต้องเช็คอินก่อน เพราะนี่คือทางแก้เมื่อลืมลงรายงานของกะที่ผ่านมาแล้ว
 */
myRouter.post(
  '/cases/:id/reports',
  asyncRoute(async (req, res, next) => {
    const caseRow = await myCaseRow(req);
    if (!caseRow) return next(notFound('ไม่พบเคสนี้ หรือไม่ใช่เคสที่คุณรับผิดชอบ'));
    if (CLOSED_CASE.includes(caseRow.status)) throw new ApiError(409, 'เคสนี้จบไปแล้ว บันทึกรายงานเพิ่มไม่ได้');

    const input = createReportSchema.parse(req.body ?? {});
    if (input.visit_id == null) throw new ApiError(400, 'กรุณาเลือกกะที่จะลงรายงานย้อนหลัง');
    const visit = await cases.findVisit(input.visit_id);
    if (!visit || visit.case_id !== caseRow.case_id || visit.assigned_to !== req.user.employee_id) {
      return next(notFound('ไม่พบกะนี้ หรือไม่ใช่กะที่คุณรับผิดชอบในเคสนี้'));
    }
    if (visit.visit_date > todayTH()) throw new ApiError(409, 'กะนี้ยังไม่ถึงวัน — ลงรายงานย้อนหลังไม่ได้');

    res.status(201).json(await cases.addReport(caseRow.case_id, input, req.user));
  }),
);

/**
 * แก้รายงานของตัวเอง — ใบที่คนอื่นเขียนแก้ไม่ได้ (ตอบ 404 เหมือนไม่มี ไม่บอกใบ้ว่ามีใบนี้อยู่)
 * ลบไม่ได้ทั้งของตัวเองและของคนอื่น — เป็นบันทึกทางการแพทย์ ให้ผู้จัดการเป็นคนลบจากหลังบ้าน
 */
myRouter.patch(
  '/cases/:id/reports/:reportId',
  asyncRoute(async (req, res, next) => {
    const caseRow = await myCaseRow(req);
    if (!caseRow) return next(notFound('ไม่พบเคสนี้ หรือไม่ใช่เคสที่คุณรับผิดชอบ'));
    if (CLOSED_CASE.includes(caseRow.status)) throw new ApiError(409, 'เคสนี้จบไปแล้ว แก้รายงานไม่ได้');

    const report = await cases.findReport(req.params.id, Number(req.params.reportId));
    if (!report || report.reported_by !== req.user.employee_id) {
      return next(notFound('ไม่พบรายงานนี้ หรือไม่ใช่รายงานที่คุณบันทึกไว้'));
    }

    const input = updateReportSchema.parse(req.body ?? {});
    await ensureVisitInCase(req.params.id, input.visit_id);
    /* ย้ายรายงานไปกะอื่นได้เฉพาะกะของตัวเอง — เกณฑ์เดียวกับตอนลงรายงาน (POST ข้างบน) · ตรวจ 13 พ.ย. 2569
       ไม่งั้นรายงานของเราไปโผล่เป็นรายงานของกะเพื่อนในเคสเดียวกัน */
    if (input.visit_id != null && input.visit_id !== report.visit_id) {
      const visit = await cases.findVisit(input.visit_id);
      if (!visit || visit.assigned_to !== req.user.employee_id) {
        return next(notFound('ไม่พบกะนี้ หรือไม่ใช่กะที่คุณรับผิดชอบในเคสนี้'));
      }
    }
    res.json(await editReport(req.params.id, report, input));
  }),
);

/** รูปแนบรายงาน (หลายรูป) ในเคสที่ฉันเข้าถึงได้ — เกณฑ์เดียวกับการอ่านรายงาน */
myRouter.get(
  '/cases/:id/reports/:reportId/images/:imageId',
  asyncRoute(async (req, res, next) => {
    if (!(await myCaseRow(req))) return next(notFound('ไม่พบเคสนี้ หรือไม่ใช่เคสที่คุณรับผิดชอบ'));
    // ใบในประวัติการรักษาอาจลงไว้ในเคสก่อนหน้าของคนเดียวกัน — หา case_id จริงของใบ (คนละผู้รับบริการ = ไม่เจอ)
    const reportCase = await cases.reportCaseInPatientScope(req.params.id, Number(req.params.reportId));
    // พนักงานพาร์ทเนอร์ — รูปของรายงานในเคสนี้เท่านั้น (เหมือนรายการประวัติด้านบน)
    if (!reportCase || (req.user.partner_id && reportCase !== req.params.id)) return next(notFound('ไม่พบรูปนี้'));
    const row = await cases.findReportImage(reportCase, Number(req.params.reportId), Number(req.params.imageId));
    if (!row) return next(notFound('ไม่พบรูปนี้'));
    res.setHeader('Content-Type', row.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(row.data);
  }),
);

/** รูปแผลของรายงานในเคสที่ฉันเข้าถึงได้ — เกณฑ์เดียวกับการอ่านรายงาน */
myRouter.get(
  '/cases/:id/reports/:reportId/photo',
  asyncRoute(async (req, res, next) => {
    if (!(await myCaseRow(req))) return next(notFound('ไม่พบเคสนี้ หรือไม่ใช่เคสที่คุณรับผิดชอบ'));

    const reportCase = await cases.reportCaseInPatientScope(req.params.id, Number(req.params.reportId));
    if (!reportCase || (req.user.partner_id && reportCase !== req.params.id)) return next(notFound('รายงานนี้ไม่มีรูปแผล'));
    const row = await cases.findReportPhoto(Number(req.params.reportId), reportCase);
    if (!row) return next(notFound('รายงานนี้ไม่มีรูปแผล'));
    res.setHeader('Content-Type', row.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(row.data);
  }),
);

// ---------- รายงานอาการรายกะ (หน้างานวันนี้) ----------
// เคสกายภาพ 10 ครั้ง = 10 กะ จึงต้องบันทึกได้ครบ 10 ใบ โดยแต่ละใบรู้ว่าเป็นของนัดครั้งไหน
// เส้นนี้อ้างด้วย visit_id ตรงๆ แบบเดียวกับเช็คอิน/เช็คเอาท์ — หน้างานวันนี้มีแต่กะอยู่ในมือ ไม่ได้เปิดจากหน้าเคส

/** รายงานของกะนี้ (ของทุกคนที่บันทึกไว้ ไม่ใช่เฉพาะของฉัน) */
myRouter.get(
  '/visits/:id/reports',
  asyncRoute(async (req, res, next) => {
    const visit = await myVisit(req);
    if (!visit) return next(notFound('ไม่พบกะนี้ หรือไม่ใช่กะที่คุณรับผิดชอบ'));
    res.json(await cases.listReportsForVisit(visit.visit_id));
  }),
);

/**
 * บันทึกรายงานของกะนี้ — เคส/กะมาจากตัวกะเอง ไม่รับจาก body (ลงรายงานให้กะคนอื่นไม่ได้)
 * ไม่บังคับว่าต้องเช็คอินก่อน: กะที่ลืมกดเช็คอินก็ยังต้องบันทึกอาการที่เจอได้
 * และวันเดียวบันทึกซ้ำได้ (เช้า/เย็น อาการเปลี่ยน) — ไม่ปิดกั้นไว้ที่ใบเดียวต่อกะ
 */
myRouter.post(
  '/visits/:id/reports',
  asyncRoute(async (req, res, next) => {
    const visit = await myVisit(req);
    if (!visit) return next(notFound('ไม่พบกะนี้ หรือไม่ใช่กะที่คุณรับผิดชอบ'));
    if (CLOSED_CASE.includes(visit.case_status)) throw new ApiError(409, 'เคสนี้จบไปแล้ว บันทึกรายงานเพิ่มไม่ได้');

    const input = createReportSchema.parse(req.body ?? {});
    const report = await cases.addReport(visit.case_id, { ...input, visit_id: visit.visit_id }, req.user);
    res.status(201).json(report);
  }),
);

/**
 * ส่งไฟล์รูปเซลฟี่ตอนเช็คอินออกไปตรงๆ — แท็ก <img> เรียกเส้นนี้ (คุกกี้ session ไปด้วยอัตโนมัติ)
 *
 * เจ้าของรูปคือ "คนที่กดเช็คอิน" (checked_in_by) ไม่ใช่ "คนที่ถือกะอยู่ตอนนี้" (assigned_to)
 * สองค่านี้แยกจากกันได้จริง: แอดมินสลับกะไปให้คนอื่นหลังจากคนแรกเช็คอินไปแล้ว
 * เทียบแค่ assigned_to คนใหม่จึงเปิดรูปหน้าของเพื่อนร่วมงานได้ (พิสูจน์แล้ว ตรวจรอบ 10A)
 * รูปใบหน้าเป็นข้อมูลส่วนบุคคล — ฝั่งภาคสนามให้ดูได้เฉพาะรูปของตัวเอง
 * (ฝ่ายหลังบ้านยังเปิดตรวจได้ตามเดิมที่ /api/cases/:id/visits/:visitId/photo)
 */
myRouter.get(
  '/visits/:id/photo',
  asyncRoute(async (req, res, next) => {
    const visit = await myVisit(req);
    if (!visit) return next(notFound('ไม่พบกะนี้'));
    if (visit.checked_in_by !== req.user.employee_id) return next(notFound('กะนี้ไม่มีรูปเช็คอินของคุณ'));

    const row = await cases.findVisitPhoto(visit.visit_id);
    if (!row) return next(notFound('กะนี้ไม่มีรูปเช็คอิน'));

    res.setHeader('Content-Type', row.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(row.data);
  }),
);

// ---------- แชทเคสกับญาติ (ดร.ธงชัย 24 ต.ค. 2569 แบบ ก) ----------
// ผู้ดูแล/นักกายภาพของเคสอ่านและตอบไทม์ไลน์เดียวกับที่ญาติเห็นในหน้า "ดูการดูแล" และทีมเห็นในหน้าเคส (lib/family.js)
// แจ้งเตือน LINE ทั้งสองฝั่ง: ฝั่ง chat ดึงจาก /api/integration/family/message-feed · ที่นี่ไม่ยิง LINE เอง
const isTherapist = (pos) => THERAPY_POSITIONS.includes(pos);

/* นับกะย้อนหลังแค่ 30 วัน (cases.FIELD_ACCESS_WINDOW_DAYS — ค่ากลางเดียวกับทุกเส้นของพนักงานภาคสนาม):
   คนที่ถูกสลับออกจากเคสหรือลาออกไปแล้วต้องเลิกอ่าน/เลิกตอบข้อความของครอบครัวผู้รับบริการ
   ไม่ใช่มีสิทธิ์ค้างไว้ตลอดกาลเพราะเคยมีกะหนึ่งกะเมื่อหลายเดือนก่อน
   ผู้รับผิดชอบหลัก/คนในทีมไม่ถูกกระทบ — สองอย่างนั้นแอดมินถอดออกได้ที่หน้าเคส */

async function myCaseOr404(req) {
  const caseRow = await cases.findById(req.params.id);
  if (!caseRow || !(await cases.hasFieldAccess(req.user.employee_id, req.params.id))) {
    throw notFound('ไม่พบเคสนี้ หรือไม่ใช่เคสที่คุณรับผิดชอบ');
  }
  /* แชทญาติเป็นของทีม KIN ที่ดูแลเคสต่อเนื่อง — พนักงานพาร์ทเนอร์ (ไปรายครั้ง) ไม่เห็น (partners/ · 21 พ.ย. 2569) */
  if (req.user.partner_id) throw new ApiError(403, 'แชทกับญาติใช้ได้เฉพาะทีมดูแลของ KIN');
  return caseRow;
}

/** ค่าตอบแทนของพนักงานพาร์ทเนอร์ บริษัทจ่ายเอง — ระบบ KIN ไม่มีตัวเลขของเขา */
function notPartnerStaff(req) {
  if (req.user.partner_id) throw new ApiError(403, 'ค่าตอบแทนของพนักงานพาร์ทเนอร์ดูได้จากบริษัทของคุณ');
}

myRouter.get(
  '/cases/:id/family-messages',
  asyncRoute(async (req, res) => {
    await myCaseOr404(req);
    await family.ensureFamilyTable();
    const family_count = (await family.listForCase(req.params.id)).filter((f) => f.state === 'linked' || f.accepted_at).length;
    res.set('Cache-Control', 'no-store');
    res.json({ items: await family.messagesForStaff(req.params.id, 100, req.user.employee_id), family_count });
  }),
);

myRouter.post(
  '/cases/:id/family-messages',
  asyncRoute(async (req, res) => {
    const caseRow = await myCaseOr404(req);
    if (CLOSED_CASE.includes(caseRow.status)) throw new ApiError(409, 'เคสนี้ปิดแล้ว ส่งข้อความไม่ได้');
    /* ยาวเกินให้บอก ไม่ใช่ตัดทิ้งเงียบ ๆ (ตรวจรอบ 16)
       ของเดิม .slice(0, 1000) แล้วตอบ 201 — ผู้ดูแลพิมพ์อาการยาว ๆ ส่งให้ครอบครัว
       ท้ายข้อความหายไปโดยที่ทั้งคนส่งและครอบครัวไม่รู้ว่าขาด (หน้าจอขึ้นว่าส่งสำเร็จ)
       บอกจำนวนตัวอักษรที่เกินไปด้วย จะได้ตัดเองถูกจุด */
    const raw = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (raw.length > 1000) {
      throw new ApiError(
        400,
        `ข้อความยาว ${raw.length.toLocaleString('th-TH')} ตัวอักษร เกินที่ส่งได้ 1,000 ตัว` +
          ` (เกินมา ${(raw.length - 1000).toLocaleString('th-TH')} ตัว) — แบ่งส่งเป็นสองข้อความได้ค่ะ`,
      );
    }
    const body = raw;
    /* ตรวจด้วยตัวเดียวกับที่ทีมหลังบ้านใช้โพสต์รูปเข้าไทม์ไลน์เดียวกัน (family/routes.js)
       เดิมส่ง req.body.image ดิบเข้า decodeImage — ของที่ไม่ใช่ข้อความทำให้ผู้ใช้ได้ข้อความ error ภาษาอังกฤษ */
    const photo = toImage(imageSchema.optional().nullable().parse(req.body?.image ?? null));
    if (!body && !photo) throw new ApiError(400, 'กรุณาพิมพ์ข้อความหรือแนบรูป');
    await family.ensureFamilyTable();
    const emp = await sql.one('SELECT first_name, nickname FROM employees WHERE employee_id = :id', { id: req.user.employee_id });
    const who = emp ? `${emp.first_name}${emp.nickname ? ` (${emp.nickname})` : ''}` : req.user.name;
    const row = await family.postMessage(req.params.id, {
      kind: 'staff', name: `${who} · ${isTherapist(req.user.position) ? 'นักกายภาพ' : 'ผู้ดูแล'}`,
      employeeId: req.user.employee_id, body, photo,
    });
    res.status(201).json(row);
  }),
);

myRouter.get(
  '/cases/:id/family-messages/:messageId/photo',
  asyncRoute(async (req, res) => {
    await myCaseOr404(req);
    const row = await family.messagePhoto(req.params.id, Number(req.params.messageId));
    if (!row) throw notFound('ไม่พบรูป');
    res.setHeader('Content-Type', row.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(row.data);
  }),
);

/**
 * กระดิ่งแจ้งเตือนในแอป (notify/staffInbox.js) — กะใหม่/เลื่อน/ยกเลิก + เตือนก่อนถึงกะ
 * กรองด้วย session เสมอ — อ่าน/กดอ่านแล้วได้เฉพาะของตัวเอง
 */
myRouter.get(
  '/notifications',
  asyncRoute(async (req, res) => {
    res.json(await inbox.listInbox(req.user.employee_id));
  }),
);

/**
 * แจ้งเตือนบนมือถือ (notify/webPush.js · 20 พ.ย. 2569) — สมัคร/เลิกรับต่อเครื่อง · ผูกกับคนที่ล็อกอินอยู่เสมอ
 *   GET    /push          → { enabled, public_key, subscribed } (subscribed ตาม endpoint ที่ส่งมาใน ?endpoint=)
 *   POST   /push          { endpoint, keys: { p256dh, auth } } → สมัครเครื่องนี้
 *   DELETE /push          { endpoint? } → เลิกรับเครื่องนี้ (ไม่ส่ง endpoint = ทุกเครื่องของฉัน)
 *   POST   /push/test     { endpoint } → ส่งข้อความทดสอบไปเครื่องนี้
 */
const pushSubSchema = z.object({
  endpoint: z.string().url().max(1000).refine((u) => u.startsWith('https://'), 'endpoint ต้องเป็น https'),
  keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }),
});
const endpointSchema = z.object({ endpoint: z.string().url().max(1000).optional() });

myRouter.get(
  '/push',
  asyncRoute(async (req, res) => {
    const key = webPush.publicKey();
    const endpoint = typeof req.query.endpoint === 'string' ? req.query.endpoint : null;
    res.json({
      enabled: Boolean(key),
      public_key: key,
      subscribed: key && endpoint ? await webPush.isSubscribed(req.user.employee_id, endpoint) : false,
    });
  }),
);

myRouter.post(
  '/push',
  asyncRoute(async (req, res) => {
    if (!webPush.pushReady()) throw new ApiError(503, 'ระบบยังไม่ได้เปิดใช้แจ้งเตือนบนมือถือ — แจ้งผู้ดูแลระบบ');
    await webPush.subscribe(req.user.employee_id, pushSubSchema.parse(req.body ?? {}), req.get('user-agent'));
    res.json({ subscribed: true });
  }),
);

myRouter.delete(
  '/push',
  asyncRoute(async (req, res) => {
    const { endpoint } = endpointSchema.parse(req.body ?? {});
    res.json({ removed: await webPush.unsubscribe(req.user.employee_id, endpoint ?? null) });
  }),
);

myRouter.post(
  '/push/test',
  asyncRoute(async (req, res) => {
    const { endpoint } = endpointSchema.parse(req.body ?? {});
    if (!endpoint) throw new ApiError(400, 'ไม่พบเครื่องที่จะทดสอบ');
    const sent = await webPush.sendTest(req.user.employee_id, endpoint);
    if (!sent) throw new ApiError(409, 'ส่งไม่สำเร็จ — ลองปิดแล้วเปิดแจ้งเตือนใหม่');
    res.json({ sent });
  }),
);

myRouter.post(
  '/notifications/read',
  asyncRoute(async (req, res) => {
    const ids = req.body?.ids;
    if (ids !== undefined && !Array.isArray(ids)) throw new ApiError(400, 'ids ต้องเป็นรายการตัวเลข');
    const updated = await inbox.markRead(req.user.employee_id, ids ?? null);
    res.json({ updated });
  }),
);

/**
 * เสนอเวลาที่สะดวกรับงาน (cases/proposals.js · ผู้ใช้ขอ 30 พ.ย. 2569) — นักกายภาพของ KIN · เฉพาะเคสที่ผูกกับตัวเองอยู่แล้ว
 *   GET    /proposal-cases    เคสที่เสนอเวลาได้ (ช่องเลือกเคสในตารางงาน)
 *   GET    /proposals?case_id=|month=YYYY-MM   ข้อเสนอของฉัน
 *   POST   /cases/:id/proposals { slots: [{ date, start, end }], note? }   รออนุมัติจากแอดมิน
 *   DELETE /proposals/:id      ถอนข้อเสนอที่ยังรออนุมัติ
 */
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'เวลาต้องอยู่ในรูปแบบ HH:MM (24 ชม.)');
const proposalSchema = z.object({
  slots: z
    .array(z.object({
      date: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'วันที่ต้องอยู่ในรูปแบบ YYYY-MM-DD')
        // วันที่ไม่มีจริง (เช่น 31 ก.พ.) ผ่าน regex ได้ — ตรวจกับปฏิทินจริงอีกชั้น
        .refine((d) => new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d, 'ไม่มีวันที่นี้ในปฏิทิน'),
      start: hhmm,
      end: hhmm,
    }))
    .min(1, 'กรุณาเลือกวันและเวลาที่สะดวกอย่างน้อย 1 ช่วง')
    .max(proposals.MAX_PROPOSALS_PER_SUBMIT, `เสนอได้ครั้งละไม่เกิน ${proposals.MAX_PROPOSALS_PER_SUBMIT} ช่วง`),
  note: z.string().trim().max(300).optional().nullable(),
});

myRouter.get(
  '/proposal-cases',
  asyncRoute(async (req, res) => res.json(await proposals.proposableCases(req.user))),
);

myRouter.get(
  '/proposals',
  asyncRoute(async (req, res) => {
    if (!proposals.canPropose(req.user)) return res.json([]);
    const caseId = typeof req.query.case_id === 'string' && req.query.case_id ? req.query.case_id : null;
    const month = typeof req.query.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month) ? req.query.month : null;
    res.json(await proposals.listMine(req.user.employee_id, { caseId, month }));
  }),
);

myRouter.post(
  '/cases/:id/proposals',
  asyncRoute(async (req, res) => {
    const { slots, note } = proposalSchema.parse(req.body ?? {});
    res.status(201).json(await proposals.propose(req.user, req.params.id, slots, note ?? null));
  }),
);

myRouter.delete(
  '/proposals/:id',
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw notFound('ไม่พบข้อเสนอนี้');
    await proposals.withdraw(req.user.employee_id, id);
    res.json({ ok: true });
  }),
);
