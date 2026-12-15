import { Router } from 'express';
import * as repo from './repo.js';
import * as employees from '../employees/repo.js';
import * as invoices from '../invoices/repo.js';
// ตัวสร้างใบร่างอยู่ที่ชั้น route ของใบแจ้งหนี้ เพราะต้องใช้ตรรกะหาผู้จ่ายชุดเดียวกับตอนกดออกใบเอง
import { createDraftForCase, resolvePayer } from '../invoices/routes.js';
import {
  createCaseSchema,
  updateCaseSchema,
  assignSchema,
  releasePaySchema,
  payShareAgreementSchema,
  cancelSchema,
  closeCaseSchema,
  listQuerySchema,
  periodSchema,
  calendarQuerySchema,
  createVisitSchema,
  updateVisitSchema,
  moveVisitSchema,
  bulkVisitSchema,
  previewVisitsSchema,
  visitRangeSchema,
  geocodeSchema,
  mapLinkSchema,
  placeSearchSchema,
  adjustVisitSchema,
  decidePaySchema,
  createReportSchema,
  updateReportSchema,
  reportQuerySchema,
  hasReportContent,
  attendanceQuerySchema,
  CASE_TYPES,
  CASE_STATUSES,
} from './schema.js';
import { sql } from '../db/index.js';
import { caseCode } from './caseCode.js';
import * as caseEvents from '../notify/caseEvents.js';
import { notifySafely } from '../notify/caseEvents.js';
import { geocode, reverseGeocode, searchPlaces } from '../lib/geocode.js';
import { resolveMapLink } from '../lib/maplink.js';
import { can, canSeeStaffPay, requirePermission } from '../lib/auth.js';
import { FRONT_POSITIONS } from '../employees/schema.js';
import * as partners from '../partners/repo.js';
import * as proposals from './proposals.js';
import * as inbox from '../notify/staffInbox.js';
import { ApiError, asyncRoute, notFound } from '../lib/errors.js';
import { ensureFamilyTable } from '../lib/family.js';
import { reasonText, resolveReason } from '../categories/repo.js';

export const casesRouter = Router();

// พนักงานที่ลาออก/พักงาน รับเคสใหม่ไม่ได้
const ASSIGNABLE_STATUSES = ['active', 'probation'];

// สถานะปลายทาง — เคสจบไปแล้ว ต้องกด "เปิดเคสใหม่" ก่อนถึงจะจับคู่/เริ่ม/ยกเลิกได้อีก
const TERMINAL_STATUSES = ['closed', 'cancelled'];
const isTerminal = (caseRow) => TERMINAL_STATUSES.includes(caseRow.status);

/**
 * ตัดต้นทุน/ค่าจ้างออกจากเคสก่อนส่งให้คนที่ไม่ใช่ผู้จัดการ (HR เปิดเคสได้ แต่ไม่เห็นตัวเลขนี้)
 *
 * หน้าแพ็คเกจกับกายภาพตัดฟิลด์พวกนี้ที่ payload มาตั้งแต่แรก แต่เส้นของเคสไม่เคยตัด —
 * SELECT ของเคสพ่วง staff_pay ของเรท/แพ็คเกจมาด้วย (ไว้เติมค่าจ้างให้อัตโนมัติฝั่ง server)
 * HR จึงเห็นค่าจ้างครบทุกใบผ่าน GET /api/cases ทั้งที่หน้าจอตั้งใจซ่อนไว้
 *
 * ตัดที่ชั้น route ไม่ใช่ที่ repo เพราะ repo ถูกเรียกจากฝั่ง server ด้วยกันเอง
 * (payFromService, syncOpenFromCase) ซึ่งต้องใช้ตัวเลขจริงเสมอไม่ว่าใครเป็นคนกดปุ่ม
 */
const PAY_FIELDS = ['staff_pay', 'rate_staff_pay', 'physio_staff_pay', 'carried_staff_paid'];

/**
 * แพ็กกายภาพเสริมที่เก็บเงินรวมในใบของเคส Homecare (bill_with_parent) เปลี่ยน -> ซิงก์ใบที่ยังแก้ได้ของเคส Homecare
 * ใบประกอบบรรทัดแพ็กสดจากเคสกายภาพ (ดู bundledAddons ใน invoices/repo.js) จึงแค่สั่งซิงก์ฝั่ง Homecare
 * ซิงก์ไม่สำเร็จไม่ล้มคำขอ (เคส/การเปลี่ยนแปลงเกิดแล้ว) — คืน false ให้ผู้เรียกตัดสินใจ/แจ้งเอง
 */
async function syncBundleParent(physioCase) {
  if (!physioCase?.bill_with_parent || !physioCase.addon_of) return false;
  try {
    const parent = await repo.findById(physioCase.addon_of);
    if (!parent) return false;
    await invoices.syncOpenFromCase(parent, await resolvePayer(parent));
    return true;
  } catch (err) {
    console.error(`[cases] ซิงก์ใบของเคส Homecare ${physioCase.addon_of} ตามแพ็กเสริม ${physioCase.case_id} ไม่สำเร็จ:`, err.message);
    return false;
  }
}

function visible(req, caseRow) {
  if (!caseRow || canSeeStaffPay(req.user?.position)) return caseRow;
  const shown = { ...caseRow };
  for (const f of PAY_FIELDS) delete shown[f];
  return shown;
}

const visibleList = (req, rows) => rows.map((row) => visible(req, row));

/** มีเพียง manager ที่ส่งต้นทุนพนักงานเข้ามาได้; HR ยังเปิด/แก้เคสได้และให้ server เติมจากแพ็คเกจ */
export function ensureCanSetStaffPay(req, body) {
  // ค่าจ้างที่จ่ายพนักงานนอกระบบ (เคสกลางทาง) เป็นตัวเลขฝั่งต้นทุนเหมือนค่าจ้าง — กติกาเดียวกัน
  const sent = ['staff_pay', 'carried_staff_paid'].some((f) => Object.prototype.hasOwnProperty.call(body ?? {}, f));
  if (sent && !canSeeStaffPay(req.user?.position)) {
    throw new ApiError(403, 'เฉพาะผู้จัดการเท่านั้นที่กำหนดค่าจ้างพนักงานได้');
  }
}

/* กะไม่มีตัวเลขค่าจ้างติดมาแล้ว — ค่าจ้างเป็นก้อนเดียวต่อเคส (ดู PAY_FIELDS ด้านบน + releasePay)
   จึงไม่ต้องกรองรายการกะ และไม่ต้องกันค่าจ้างรายกะที่ส่งเข้ามา เพราะไม่มีช่องนั้นให้เขียนอีกแล้ว */

/** โหลดเคสจาก case_id (PK) ก่อนทุก route ที่มี :id — ไม่มีก็ 404 ตั้งแต่ตรงนี้ */
casesRouter.param('id', (req, res, next, id) => {
  repo
    .findById(id)
    .then((found) => {
      if (!found) return next(notFound(`ไม่พบเคสรหัส ${caseCode(id)}`));
      req.case = found;
      next();
    })
    .catch(next);
});

casesRouter.get('/meta', (req, res) => {
  res.json({ case_types: CASE_TYPES, statuses: CASE_STATUSES });
});

/** เวลาที่นักกายภาพเสนอ รออนุมัติ ทั้งระบบ (cases/proposals.js · 30 พ.ย. 2569) — หน้าตารางงาน · ต้องอยู่เหนือ '/:id' */
casesRouter.get(
  '/proposals/pending',
  asyncRoute(async (req, res) => res.json(await proposals.listPending())),
);

casesRouter.get(
  '/summary',
  asyncRoute(async (req, res) => {
    const period = periodSchema.parse({
      year: req.query.year || undefined,
      month: req.query.month || undefined,
    });
    res.json(await repo.summary(period));
  }),
);

/** ข้อมูลกราฟหน้าภาพรวม (กะรายวัน · เคสใหม่รายเดือน · ภาระงานพนักงาน) — ต้องอยู่เหนือ '/:id' */
casesRouter.get(
  '/dashboard',
  asyncRoute(async (req, res) => res.json(await repo.dashboardCharts())),
);

/** ปี/เดือนที่มีเคสอยู่จริง — ให้หน้าเว็บเอาไปทำ dropdown เลือกช่วงเวลา */
casesRouter.get(
  '/periods',
  asyncRoute(async (req, res) => res.json(await repo.periods())),
);

/** ตารางงานรายเดือน — เคสที่ช่วงวันให้บริการคาบเกี่ยวเดือนที่ขอ (ต้องมาก่อน '/:id') */
casesRouter.get(
  '/calendar',
  asyncRoute(async (req, res) => {
    const period = calendarQuerySchema.parse({
      year: req.query.year,
      month: req.query.month,
      employee_id: req.query.employee_id || undefined,
    });
    res.json(await repo.calendar(period));
  }),
);

/** รายชื่อพนักงานที่รับเคสได้ พร้อมจำนวนเคสที่ถืออยู่ — ให้ dropdown จับคู่ใช้ */
casesRouter.get(
  '/assignable-employees',
  asyncRoute(async (req, res) => res.json(await repo.assignableEmployees())),
);

// ---------- ระบบเช็คอิน (ฝั่ง admin) — ต้องมาก่อน '/:id' ----------

/** รายการมาทำงานทั้งหมด (เช็คอินแล้ว) — กรองตามเดือน/พนักงาน */
casesRouter.get(
  '/attendance',
  asyncRoute(async (req, res) => {
    const query = attendanceQuerySchema.parse({
      month: req.query.month || undefined,
      employee_id: req.query.employee_id || undefined,
    });
    res.json(await repo.attendanceList(query));
  }),
);

/** รายการต้องตรวจ — ขาดงาน / ค้างเช็คเอาท์ / นอกพื้นที่ */
casesRouter.get(
  '/attendance/exceptions',
  asyncRoute(async (req, res) => res.json(await repo.attendanceExceptions())),
);

/** คิวกะที่ทำงานจบแล้วแต่ยังไม่ได้อนุมัติค่าจ้าง — ต้องมาก่อน '/:id' */
casesRouter.get(
  '/attendance/pending',
  asyncRoute(async (req, res) => {
    const query = attendanceQuerySchema.parse({
      month: req.query.month || undefined,
      employee_id: req.query.employee_id || undefined,
    });
    res.json(await repo.pendingApprovals(query));
  }),
);

/**
 * อนุมัติ/ไม่อนุมัติค่าจ้างของกะที่เลือก — เงินจะเข้าสรุปค่าตอบแทนของพนักงานก็ต่อเมื่อผ่านเส้นนี้
 * แตะเฉพาะกะที่ยังรออยู่ กดซ้ำหรือกดจากหน้าที่ข้อมูลเก่าจึงไม่ทับผลที่ตัดสินไปแล้ว
 */
casesRouter.post(
  '/attendance/decide',
  asyncRoute(async (req, res) => {
    /* เส้นพี่น้องทุกเส้นที่แตะค่าจ้าง (/:id/pay · /pay/shares · approve-pay) มี ensureCanPay ครบ เส้นนี้เส้นเดียวที่ลืม
       ปุ่มนี้อยู่บนหน้า /payroll (หมวด money) เท่านั้น แต่ requireCaseAccess ปล่อยหมวด office ผ่านด้วย
       → HR/Admin HC ที่ไม่มีปุ่มในจอ ยิง API ตรงแล้วอนุมัติกะได้จริง (ยิงจริงได้ 200 changed:1 · ตรวจรอบ 9)
       "กะที่อนุมัติแล้ว" คือเงื่อนไขปลดให้เงินไหลเข้าสรุปค่าตอบแทน จึงต้องอยู่ในมือคนที่ดูแลเงินเท่านั้น */
    ensureCanPay(req);
    const input = decidePaySchema.parse(req.body);
    res.json(await repo.decideVisitPay(input.visit_ids, input, req.user));
  }),
);

/** สรุปค่าตอบแทนรายเดือนต่อพนักงาน (payroll) — ไม่ส่งเดือน = เดือนปัจจุบัน (โซนไทย), ไม่ส่งพนักงาน = ทุกคน */
casesRouter.get(
  '/attendance/report',
  requirePermission('payroll', 'บัญชีของคุณไม่มีสิทธิ์ดูสรุปค่าตอบแทน'),
  asyncRoute(async (req, res) => {
    const { month, employee_id } = attendanceQuerySchema.parse({
      month: req.query.month || undefined,
      employee_id: req.query.employee_id || undefined,
    });
    const ym = month ?? new Date(Date.now() + 7 * 3.6e6).toISOString().slice(0, 7);
    res.json(await repo.attendanceReport(ym, employee_id ?? null));
  }),
);

/** แปลงที่อยู่เป็นพิกัด (ผ่าน Google Geocoding ฝั่ง server) — ให้หน้าเคสตั้งพิกัด */
casesRouter.post(
  '/geocode',
  asyncRoute(async (req, res) => {
    const { address } = geocodeSchema.parse(req.body);
    const result = await geocode(address);
    if (!result) throw new ApiError(404, 'หาพิกัดจากที่อยู่นี้ไม่ได้ — ลองระบุที่อยู่ให้ชัดขึ้น หรือปักหมุด/กรอกพิกัดเอง');
    res.json(result);
  }),
);

/**
 * อ่านพิกัด + ที่อยู่ จากลิงก์ Google Maps ที่ผู้ใช้วางมา (รองรับลิงก์ย่อจากปุ่มแชร์)
 * ดึงพิกัดจากลิงก์ก่อน แล้ว reverse-geocode เป็นที่อยู่อ่านออก (ถ้ามี server key)
 */
casesRouter.post(
  '/resolve-map-link',
  asyncRoute(async (req, res) => {
    const { url } = mapLinkSchema.parse(req.body);
    const loc = await resolveMapLink(url);
    if (!loc) {
      throw new ApiError(422, 'อ่านพิกัดจากลิงก์นี้ไม่ได้ — แนะนำใช้ลิงก์จากปุ่ม "แชร์" ในแอป Google Maps');
    }
    const address = await reverseGeocode(loc.lat, loc.lng);
    res.json({ lat: loc.lat, lng: loc.lng, address });
  }),
);

/** ค้นหาสถานที่จากการพิมพ์ชื่อ/ที่อยู่ — คืนหลายผลลัพธ์ให้ผู้ใช้เลือก */
casesRouter.post(
  '/search-place',
  asyncRoute(async (req, res) => {
    const { query, near_lat: lat, near_lng: lng } = placeSearchSchema.parse(req.body);
    // ต้องมาครบคู่ถึงจะใช้เอนเอียงได้ — มีแค่ค่าเดียวไม่ใช่พิกัด
    const near = lat != null && lng != null ? { lat, lng } : null;
    res.json({ results: await searchPlaces(query, { near }) });
  }),
);

casesRouter.get(
  '/',
  asyncRoute(async (req, res) => {
    const query = listQuerySchema.parse(req.query);
    const page = await repo.list(query);
    res.json({ ...page, data: visibleList(req, page.data) });
  }),
);

casesRouter.post(
  '/',
  asyncRoute(async (req, res) => {
    ensureCanSetStaffPay(req, req.body);
    const input = createCaseSchema.parse(req.body);
    if (input.assigned_to) await ensureAssignable(input.assigned_to);
    // ทีมที่ส่งมาพร้อมการเปิดเคสใช้กติกาเดียวกับ POST /:id/team — ลาออก/พักงาน/สายสำนักงาน เข้าทีมไม่ได้
    for (const employeeId of new Set(input.team ?? [])) await ensureAssignable(employeeId);

    let created = await repo.create(input, req.user);

    /* แพ็กกายภาพเสริมที่ขอเก็บเงินรวมในใบของเคส Homecare — ซิงก์ใบร่าง Homecare ให้มีบรรทัดแพ็กนี้
       แล้วตรวจว่าเข้าไปจริง (ใบออกไปแล้ว/แบ่งมัดจำแล้ว/รับเงินแล้ว/แก้มือไว้ = ซิงก์ข้าม)
       ไม่เข้า = กลับไปออกใบของตัวเองตามปกติ — แพ็กต้องถูกเก็บเงินที่ใดที่หนึ่งเสมอ */
    let billedWithParent = false;
    if (created.bill_with_parent) {
      billedWithParent = await syncBundleParent(created);
      if (billedWithParent) billedWithParent = await invoices.bundleCovered(created.case_id);
      if (!billedWithParent) created = await repo.billSeparately(created.case_id, req.user);
    }

    /* เปิดเคสแล้วออกใบแจ้งหนี้ (ร่าง) ให้เลย — ทุกเคสจบด้วยการเก็บเงินอยู่แล้ว
       การต้องกลับมากดออกใบทีหลังคือขั้นตอนที่ลืมได้ และลืมเมื่อไหร่ก็ไม่มีอะไรเตือน
       เป็น "ร่าง" ไม่ใช่ใบที่ออกแล้ว จึงยังแก้/ลบได้ และซิงก์ตามเคสให้เองจนกว่าจะกดออกใบจริง

       ใบล้มไม่ควรทำให้การเปิดเคสล้มตาม — เคสถูกสร้างไปแล้ว ตอบ error กลับไปจะกลายเป็น
       "เปิดเคสไม่สำเร็จ" ทั้งที่เคสอยู่ในระบบแล้ว · ปุ่มออกใบเองในหน้าเคสยังใช้ได้ตามเดิม */
    let invoiceDraftCreated = true;
    try {
      await createDraftForCase(created, req.user);
    } catch (err) {
      invoiceDraftCreated = false;
      console.error(`[POST /api/cases] ออกใบแจ้งหนี้อัตโนมัติให้ ${created.case_id} ไม่สำเร็จ:`, err.message);
    }

    res.status(201).json({
      ...visible(req, created),
      invoice_draft_created: billedWithParent ? null : invoiceDraftCreated,
      billed_with_parent: billedWithParent,
    });
  }),
);

casesRouter.get('/:id', (req, res) => res.json(visible(req, req.case)));

/** ประวัติการทำรายการของเคส — ใครจับคู่/ปิด/ยกเลิก เมื่อไหร่ (ดู case_events) */
casesRouter.get(
  '/:id/events',
  asyncRoute(async (req, res) => {
    const events = await repo.listEvents(req.params.id);
    /* ปล่อยค่าจ้าง / ตั้งส่วนแบ่ง บันทึกยอดเงินรายคนไว้ในข้อความ — คนที่ไม่มีสิทธิ์ดูค่าจ้าง (HR/Admin HC) ห้ามเห็น */
    const PAY_EVENTS = ['pay_released', 'pay_shares'];
    res.json(canSeeStaffPay(req.user?.position) ? events : events.filter((e) => !PAY_EVENTS.includes(e.event)));
  }),
);

// ---------- ค่าจ้างของเคส (ก้อนเดียว ผู้จัดการกดปล่อยเอง) ----------

/** ตัวเลขเงินในข้อความ error — อ่านง่ายกว่า 15000 ที่ต้องนับหลักเอง */
const baht = (n) => Number(n).toLocaleString('th-TH');

/** เฉพาะผู้จัดการเท่านั้นที่แตะเรื่องเงินค่าจ้างได้ — HR เห็นเคสได้แต่ไม่เห็นและไม่สั่งจ่ายตัวเลขนี้ */
function ensureCanPay(req) {
  // ปล่อย/อนุมัติค่าจ้าง = งานของเมนูค่าตอบแทนพนักงาน (ตั้งได้ในหน้าจัดการสิทธิ์)
  if (!can(req.user?.position, 'payroll')) {
    throw new ApiError(403, 'บัญชีของคุณไม่มีสิทธิ์ปล่อยค่าจ้าง');
  }
}

/** ค่าจ้างของเคสนี้: ยอดเหมา · ปล่อยไปแล้วเท่าไหร่ · เหลือเท่าไหร่ · ถ้าปล่อยตอนนี้ใครได้เท่าไหร่ */
casesRouter.get(
  '/:id/pay',
  asyncRoute(async (req, res) => {
    ensureCanPay(req);
    res.json(await repo.payStatus(req.params.id));
  }),
);

/**
 * ตั้งข้อตกลงส่วนแบ่งของเคส — "เคสนี้ ใครได้เท่าไหร่" ใช้กับทุกงวดที่ปล่อยหลังจากนี้
 *
 * ค่าปริยายของระบบคือหารเท่ากันทุกคนที่ลงแรงในเคส (สองคนคนละครึ่ง สามคนหารสาม)
 * เส้นนี้มีไว้สำหรับตอนที่ตกลงกันเป็นอย่างอื่น เช่น ค่าจ้าง 15,000 ที่คนลงแรงมากกว่ารับ 9,000
 * อีกคนรับ 6,000 — ตั้งครั้งเดียวแล้วทุกงวดแบ่งตามนี้เอง ไม่ต้องมานั่งคิดเลขทุกครั้งที่ปล่อย
 *
 * ผลรวมต้องเท่ากับค่าจ้างของเคสพอดี เพราะมันคือการ "แบ่งก้อนนั้น" ไม่ใช่ตั้งเป้าลอยๆ
 * ถ้าไม่บังคับ เคสจะจบลงด้วยเงินที่แบ่งไม่หมดหรือแบ่งเกินโดยไม่มีใครรู้จนถึงงวดสุดท้าย
 */
casesRouter.put(
  '/:id/pay/shares',
  asyncRoute(async (req, res) => {
    ensureCanPay(req);
    const { shares } = payShareAgreementSchema.parse(req.body ?? {});

    const status = await repo.payStatus(req.params.id);
    if (status.staff_pay == null) {
      throw new ApiError(409, 'เคสนี้ยังไม่ได้ตั้งค่าจ้างพนักงาน — ตั้งยอดของเคสก่อนจึงจะแบ่งส่วนได้');
    }

    if (shares.length > 0) {
      const known = new Set(status.shares.map((r) => r.employee_id));
      const stranger = shares.find((r) => !known.has(r.employee_id));
      if (stranger) {
        throw new ApiError(
          400,
          `${stranger.employee_id} ไม่ได้มีส่วนในเคสนี้ — ตั้งส่วนแบ่งได้เฉพาะผู้รับผิดชอบหลัก คนในทีมดูแลเคส` +
            ' คนที่มีกะในเคส หรือเคยได้รับค่าจ้างของเคสนี้ไปก่อนหน้า',
        );
      }

      if (new Set(shares.map((r) => r.employee_id)).size !== shares.length) {
        throw new ApiError(400, 'มีชื่อพนักงานซ้ำในข้อตกลง — หนึ่งคนมีได้บรรทัดเดียว');
      }

      const sum = Math.round(shares.reduce((n, r) => n + r.share, 0) * 100) / 100;
      if (sum !== Math.round(status.staff_pay * 100) / 100) {
        throw new ApiError(
          400,
          `ผลรวมของส่วนแบ่งคือ ${baht(sum)} บาท แต่ค่าจ้างของเคสคือ ${baht(status.staff_pay)} บาท — ` +
            'ต้องเท่ากันพอดี ไม่งั้นจะมีเงินที่ไม่มีเจ้าของหรือแบ่งเกินก้อนที่มีอยู่',
        );
      }
    }

    res.json(await repo.setPayShares(req.params.id, shares, req.user));
  }),
);

/**
 * ปล่อยค่าจ้างของเคส — ทีละงวด แบ่งตามข้อตกลงส่วนแบ่ง (ปริยาย = หารเท่ากัน)
 *
 * ไม่ระบุยอด = ปล่อยยอดคงเหลือทั้งหมด (กรณีปกติ: งานจบแล้วจ่ายให้ครบ)
 * ระบุเอง = แบ่งจ่ายเป็นงวด เช่น เคส 20,000 ที่ตกลงกันไว้สองงวด → กรอก 7,000 แล้วที่เหลือ
 * 13,000 ค่อยปล่อยเป็นงวดที่สอง (ยอดที่กรอกถูกหักออกจากยอดเหมาทันที ไม่ต้องมานั่งลบเอง)
 *
 * เพดานคือ MAX_INSTALLMENTS งวดต่อเคส และนับแยกทุกเคส — เคสอื่นของพนักงานคนเดียวกัน
 * มีงวดของตัวเองครบชุด ไม่ใช่โควตารวมของคน
 *
 * ห้ามปล่อยเกินยอดเหมาของเคส — "เคสหนึ่งใบ = งานหนึ่งชิ้น = ค่าจ้างหนึ่งก้อน"
 * ถ้าตกลงเพิ่มกับพนักงานจริง ให้แก้ค่าจ้างของเคสก่อน จะได้เหลือร่องรอยว่ายอดที่ตกลงเปลี่ยนไปเท่าไหร่
 */
casesRouter.post(
  '/:id/pay/release',
  asyncRoute(async (req, res) => {
    ensureCanPay(req);
    const input = releasePaySchema.parse(req.body ?? {});

    const previous = await repo.findPayReleaseRequest(input.request_id);
    if (previous) {
      if (previous.case_id !== req.params.id) {
        throw new ApiError(409, 'รหัสคำขอนี้ถูกใช้กับเคสอื่นแล้ว กรุณาโหลดข้อมูลใหม่แล้วลองอีกครั้ง');
      }
      return res.json(await repo.payStatus(req.params.id));
    }

    const status = await repo.payStatus(req.params.id);
    if (status.staff_pay == null) {
      throw new ApiError(409, 'เคสนี้ยังไม่ได้ตั้งค่าจ้างพนักงาน — ตั้งยอดเหมาของเคสก่อนจึงจะปล่อยได้');
    }
    /* ด่านเดียวที่เหลือ: ต้องรู้ว่าจะจ่ายให้ใคร — ไม่ได้ดูว่ากะครบหรือถูกยืนยันแล้วหรือยัง */
    if (status.shares.length === 0) {
      throw new ApiError(
        409,
        'เคสนี้ยังไม่มีพนักงานเลย จึงไม่รู้ว่าจะจ่ายให้ใคร — มอบหมายพนักงานหรือลงกะให้เคสนี้ก่อน',
      );
    }

    /* บอกทางออกให้ด้วย ไม่ใช่แค่ปิดประตู — ยอดที่ยังค้างอยู่ต้องออกทางใดทางหนึ่งเสมอ
       (ถอนงวดที่ปล่อยผิดคืนแล้วปล่อยใหม่ให้เต็ม หรือลดยอดเหมาลงถ้าตกลงกันว่าจ่ายเท่านี้จริง) */
    if (status.installments_left === 0) {
      throw new ApiError(
        409,
        `เคสนี้แบ่งจ่ายครบ ${status.max_installments} งวดแล้ว (ปล่อยไปรวม ${baht(status.released)} บาท` +
          `${status.remaining > 0 ? `, ยังเหลือ ${baht(status.remaining)} บาท` : ''}) — ` +
          'ถ้ายังต้องจ่ายอีก ให้ถอนงวดที่ปล่อยผิดคืนก่อน แล้วปล่อยใหม่ให้เต็มยอดในงวดนั้น',
      );
    }

    /* ไม่ระบุยอด = ปล่อย "ยอดที่ระบบเสนอ" ซึ่งเท่ากับยอดคงเหลือทุกเคส ยกเว้นเคสที่ยกเลิกกลางคัน
       (เสนอตามกะที่ไปจริง — ดู suggestedPay) · เพดานด้านล่างยังเป็นยอดเหมาเหมือนเดิม */
    const previewAmount = input.amount ?? status.suggested_remaining ?? status.remaining;
    if (previewAmount <= 0) {
      if (input.amount == null && status.prorated) {
        throw new ApiError(
          409,
          `เคสนี้ถูกยกเลิกกลางคัน — จ่ายครบ ${baht(status.released)} บาทตามกะที่ไปจริง` +
            ` ${status.worked_shifts} จาก ${status.planned_shifts} กะแล้ว` +
            ` (ยอดเหมาทั้งเคส ${baht(status.staff_pay)} บาท) — ถ้าตกลงจ่ายเพิ่ม ให้ระบุยอดเอง`,
        );
      }
      throw new ApiError(409, `เคสนี้ปล่อยค่าจ้างครบ ${baht(status.staff_pay)} บาทแล้ว ไม่เหลือยอดให้ปล่อย`);
    }
    if (previewAmount > status.remaining) {
      throw new ApiError(
        400,
        `ปล่อยได้ไม่เกินยอดคงเหลือของเคส (${baht(status.remaining)} บาท จากยอดเหมา ${baht(status.staff_pay)})` +
          ' — ถ้าตกลงจ่ายเพิ่ม ให้แก้ค่าจ้างของเคสก่อน',
      );
    }

    /* ชั้นนี้กันกรณีที่สองหน้าจอกดพร้อมกันจนงวดเกินเพดาน — status ที่อ่านไว้ข้างบนเก่าไปแล้ว
       ตอนที่ repo นับยอดและงวดจริงในทรานแซกชัน (ดูเหตุผลเต็มใน releasePay)
       ส่ง input.amount ตรงๆ เพื่อให้กรณีไม่ระบุยอดคำนวณ remaining ใหม่หลังได้ row lock */
    const result = await repo.releasePay(
      req.params.id,
      { request_id: input.request_id, amount: input.amount, note: input.note, due_date: input.due_date, shares: input.shares },
      req.user,
    );

    if (result.reason === 'not_found') throw notFound('ไม่พบเคสนี้');
    if (result.reason === 'idempotency_conflict') {
      throw new ApiError(409, 'รหัสคำขอนี้ถูกใช้กับเคสอื่นแล้ว กรุณาโหลดข้อมูลใหม่แล้วลองอีกครั้ง');
    }
    if (result.replayed) return res.json(await repo.payStatus(req.params.id));
    if (result.reason === 'staff_pay_not_set') {
      throw new ApiError(409, 'ค่าจ้างของเคสถูกล้างหรือเปลี่ยนระหว่างทำรายการ กรุณาโหลดข้อมูลใหม่');
    }
    if (result.reason === 'fully_released') {
      throw new ApiError(
        409,
        `เคสนี้ปล่อยค่าจ้างครบแล้ว — ปล่อยไปรวม ${baht(result.released)} บาท จากยอดเหมา ${baht(result.staff_pay)}`,
      );
    }
    if (result.reason === 'prorated_fully_released') {
      throw new ApiError(
        409,
        `เคสนี้ถูกยกเลิกกลางคัน — จ่ายครบ ${baht(result.released)} บาทตามกะที่ไปจริงแล้ว` +
          ` (ยอดเหมาทั้งเคส ${baht(result.staff_pay)} บาท) — ถ้าตกลงจ่ายเพิ่ม ให้ระบุยอดเอง`,
      );
    }
    if (result.reason === 'amount_exceeds_remaining') {
      throw new ApiError(
        409,
        `ยอดคงเหลือเปลี่ยนไประหว่างทำรายการ ขณะนี้ปล่อยได้ไม่เกิน ${baht(result.remaining)} บาท` +
          ` จากยอดเหมา ${baht(result.staff_pay)} บาท กรุณาตรวจสอบแล้วลองใหม่`,
      );
    }
    if (result.reason === 'invalid_amount') {
      throw new ApiError(400, 'ยอดที่ปล่อยต้องมากกว่า 0');
    }
    if (result.reason === 'installment_limit') {
      throw new ApiError(409, `เคสนี้แบ่งจ่ายครบ ${repo.MAX_INSTALLMENTS} งวดแล้ว — มีคนปล่อยงวดสุดท้ายไปพร้อมกันพอดี`);
    }
    if (result.reason === 'unknown_employee') {
      throw new ApiError(
        400,
        `${result.employee_id} ไม่ได้มีส่วนในเคสนี้ — แบ่งค่าจ้างให้ได้เฉพาะคนที่มีกะที่อนุมัติแล้ว` +
          ' หรือเคยได้รับค่าจ้างของเคสนี้ไปก่อนหน้า',
      );
    }
    if (result.reason === 'duplicate_employee') {
      throw new ApiError(400, 'มีชื่อพนักงานซ้ำในรายการแบ่ง — หนึ่งคนมีได้บรรทัดเดียวต่อหนึ่งงวด');
    }
    if (result.reason === 'share_sum_mismatch') {
      throw new ApiError(
        400,
        `ผลรวมของส่วนแบ่งคือ ${baht(result.sum)} บาท แต่ยอดของงวดนี้คือ ${baht(result.amount ?? previewAmount)} บาท — ` +
          'ต้องเท่ากันพอดี ไม่งั้นยอดเหมาของเคสจะไม่ลงตัว',
      );
    }
    if (result.reason === 'shares_required') {
      throw new ApiError(400, 'เคสนี้มีพนักงานหลายคนและยังไม่ได้ตกลงส่วนแบ่ง — กรุณาระบุยอดของแต่ละคนในงวดนี้');
    }
    if (result.reason === 'no_one_in_case') {
      throw new ApiError(409, 'เคสนี้ยังไม่มีพนักงานเลย จึงไม่รู้ว่าจะจ่ายให้ใคร');
    }
    if (result.reason === 'nothing_to_pay') {
      throw new ApiError(400, 'ไม่มีใครได้ส่วนแบ่งในงวดนี้เลย — ต้องมีอย่างน้อยหนึ่งคนที่ได้มากกว่า 0');
    }

    res.status(201).json(await repo.payStatus(req.params.id));
  }),
);

/** ถอนยอดที่ปล่อยผิดคืน — ได้เฉพาะก้อนที่ยังไม่ถูกจ่ายออกไปจริง */
casesRouter.delete(
  '/:id/pay/:payoutId',
  asyncRoute(async (req, res) => {
    ensureCanPay(req);
    const result = await repo.cancelPayout(req.params.id, Number(req.params.payoutId), req.user);

    if (result.reason === 'not_found') throw notFound('ไม่พบรายการค่าจ้างนี้ในเคสนี้');
    if (result.reason === 'already_paid') {
      throw new ApiError(409, 'ก้อนนี้จ่ายออกไปแล้ว ถอนคืนไม่ได้ — ต้องยกเลิกรอบจ่ายนั้นก่อน');
    }
    if (result.reason === 'state_changed') {
      throw new ApiError(409, 'สถานะรอบจ่ายเปลี่ยนระหว่างทำรายการ กรุณาโหลดข้อมูลใหม่แล้วลองอีกครั้ง');
    }
    res.json(await repo.payStatus(req.params.id));
  }),
);

/**
 * อนุมัติค่าจ้างของกะที่ทำจบแล้วทั้งเคสในครั้งเดียว — จังหวะที่ใช้บ่อยที่สุดคือตอนปิดเคส
 * (ไล่กดทีละกะจากคิวรวมก็ได้ แต่ตอนปิดเคสคือตอนที่ผู้จัดการกำลังดูงานทั้งก้อนนี้อยู่พอดี)
 */
casesRouter.post(
  '/:id/approve-pay',
  asyncRoute(async (req, res) => {
    /* ประตูบานที่สองของการกระทำเดียวกับ /attendance/decide — ต้องใช้กติกาชุดเดียวกัน
       เดิมบานนี้เปิดให้หมวด office ทั้งที่บานแรกปิด → HR กดรวดอนุมัติทั้งเคสได้ (ยิงจริงได้ 200 · ตรวจรอบ 10)
       ซึ่งอันตรายกว่าบานแรกเพราะอนุมัติทีเดียวทุกกะในเคส */
    ensureCanPay(req);
    const ids = await repo.pendingVisitIds(req.params.id);
    res.json(await repo.decideVisitPay(ids, { approve: true }, req.user));
  }),
);

casesRouter.patch(
  '/:id',
  asyncRoute(async (req, res) => {
    ensureCanSetStaffPay(req, req.body);
    const input = updateCaseSchema.parse(req.body);
    /* ส่งวันมาช่องเดียว — schema เทียบข้ามช่องไม่ได้ ต้องเทียบกับค่าปัจจุบันของเคส
       (Codex ข้อ 2 · 8 พ.ย. 2569) · ส่งมาทั้งคู่ schema จัดการไปแล้ว */
    const nextStart = 'start_date' in input ? input.start_date : req.case.start_date;
    const nextEnd = 'end_date' in input ? input.end_date : req.case.end_date;
    if (nextStart && nextEnd && String(nextEnd) < String(nextStart)) {
      throw new ApiError(400, 'วันสิ้นสุดต้องไม่มาก่อนวันเริ่ม', [
        { field: 'end_date', message: 'วันสิ้นสุดต้องไม่มาก่อนวันเริ่ม' },
      ]);
    }
    const updated = await repo.update(req.params.id, input, req.user);

    // แก้เคสแล้วใบแจ้งหนี้ที่ยังแก้ได้ (ร่าง/ออกใบแล้ว) ต้องตามให้ทัน — ดู syncOpenFromCase
    // ส่ง updated ตัวเต็มเข้าไป ไม่ใช่ตัวที่ตัดค่าจ้างแล้ว — การซิงก์ใบต้องใช้ราคาจริงเสมอ
    // ซิงก์เฉพาะตอนสิ่งที่ใบใช้เปลี่ยนจริง (ราคา/บริการ/ผู้จ่าย) — แก้โน้ตหรือเวลานัดไม่ควรไปแตะใบ
    let invoiceSyncFailed = false;
    if (invoices.billingSignature(req.case) !== invoices.billingSignature(updated)) {
      /* หาผู้จ่ายด้วย resolvePayer ตัวเดียวกับตอนออกใบ — ของเดิมดูแค่ customer_id ของเคส
         เคสที่ผูกผู้ว่าจ้างไว้ที่แฟ้มผู้รับบริการจึงถูกซิงก์ชื่อผู้จ่ายกลับเป็นชื่อผู้รับบริการทุกครั้งที่แก้เคส */
      try {
        const customer = await resolvePayer(updated);
        await invoices.syncOpenFromCase(updated, customer);
        // แพ็กเสริมที่เก็บรวมในใบ Homecare เปลี่ยนแพ็ก/ราคา -> ใบร่างของ Homecare ตาม
        if (updated.bill_with_parent && !(await syncBundleParent(updated))) invoiceSyncFailed = true;
      } catch (err) {
        invoiceSyncFailed = true;
        console.error(`[PATCH /api/cases/${req.params.id}] บันทึกเคสแล้วแต่ซิงก์ใบร่างไม่สำเร็จ:`, err.message);
      }
    }

    res.json({ ...visible(req, updated), invoice_sync_failed: invoiceSyncFailed });
  }),
);

/** จับคู่พนักงานกับเคส */
casesRouter.post(
  '/:id/assign',
  asyncRoute(async (req, res) => {
    const { employee_id, force } = assignSchema.parse(req.body);

    if (isTerminal(req.case)) {
      throw new ApiError(409, 'เคสนี้จบไปแล้ว — ต้องเปิดเคสใหม่ก่อนจึงจะจับคู่พนักงานได้');
    }

    /* ด่าน "พร้อมส่งคนไปไหม" (Codex ข้อ 1 · 8 พ.ย. 2569)
       การเปิดแฟ้มแบบข้อมูลค่อย ๆ มาเป็นพฤติกรรมที่ตั้งใจ จึงไม่บังคับตอนสร้างเคส
       แต่จังหวะ "จับคู่พนักงาน" คือจังหวะที่มีคนต้องเดินทางไปบ้านจริง ขาดสองอย่างนี้ไปไม่ได้:
       ที่อยู่ที่ไปถึง และเบอร์ที่โทรหาได้ · ค่าบริการไม่บังคับ (ตั้งราคาทีหลังได้)
       force: true = ผู้ใช้ยืนยันว่ารู้แล้วและยังจะมอบหมาย — จดไว้ในไทม์ไลน์เคย */
    if (!force) {
      const missing = [];
      if (!String(req.case.address ?? '').trim()) missing.push('ที่อยู่ที่ไปให้บริการ');
      if (!String(req.case.client_phone ?? '').trim()) missing.push('เบอร์ติดต่อของเคส');
      if (missing.length) {
        throw new ApiError(
          409,
          `เคสนี้ยังขาด${missing.join(' และ ')} — พนักงานไปถึงบ้านหรือโทรหาไม่ได้` +
            ' กรอกให้ครบก่อน หรือถ้าตั้งใจมอบหมายทั้งที่ยังไม่ครบ ให้ยืนยันอีกครั้ง',
          missing.map((m) => ({ field: m === 'เบอร์ติดต่อของเคส' ? 'client_phone' : 'address', message: `ยังไม่มี${m}` })),
        );
      }
    }
    await ensureAssignable(employee_id);

    const result = await repo.assign(req.params.id, employee_id, req.user);
    await notifySafely('assign', () =>
      caseEvents.onCaseStaffChanged(req.params.id, { from: req.case.assigned_to, to: result?.assigned_to }),
    );
    res.json(visible(req, result));
  }),
);

// ---------- ทีมพนักงานของเคส (เพิ่มคนดูแลได้มากกว่าหนึ่งคน) ----------

/** คนในทีม (ไม่รวมผู้รับผิดชอบหลัก ซึ่งอยู่ในตัวเคสเอง) */
casesRouter.get(
  '/:id/team',
  asyncRoute(async (req, res) => res.json(await repo.listTeam(req.params.id))),
);

/**
 * เพิ่มคนเข้าทีมดูแลเคส — ใช้กติกาเดียวกับการจับคู่คนหลัก (ลาออก/พักงานรับเคสใหม่ไม่ได้)
 * ต่างกันที่ไม่แตะสถานะเคสและไม่เปลี่ยนผู้รับผิดชอบหลัก
 */
casesRouter.post(
  '/:id/team',
  asyncRoute(async (req, res) => {
    const { employee_id } = assignSchema.parse(req.body);

    if (isTerminal(req.case)) {
      throw new ApiError(409, 'เคสนี้จบไปแล้ว — ต้องเปิดเคสใหม่ก่อนจึงจะเพิ่มพนักงานได้');
    }
    await ensureAssignable(employee_id);

    const added = await repo.addTeamMember(req.params.id, employee_id, req.user);
    if (!added) throw new ApiError(409, 'พนักงานคนนี้อยู่ในเคสนี้อยู่แล้ว');
    await notifySafely('team-add', () => caseEvents.onCaseStaffChanged(req.params.id, { to: employee_id, role: 'team' }));

    res.json(await repo.listTeam(req.params.id));
  }),
);

/** นำคนออกจากทีม — ผู้รับผิดชอบหลักถอดด้วยปุ่ม "ยกเลิกการจับคู่" เท่านั้น (คนละเส้นกัน) */
casesRouter.delete(
  '/:id/team/:employeeId',
  asyncRoute(async (req, res) => {
    const removed = await repo.removeTeamMember(req.params.id, req.params.employeeId, req.user);
    if (!removed) throw notFound('ไม่พบพนักงานคนนี้ในทีมของเคส');
    await notifySafely('team-remove', () =>
      caseEvents.onCaseStaffChanged(req.params.id, { from: req.params.employeeId, role: 'team' }),
    );
    /* กะข้างหน้าของคนที่ออกตกเป็นของคนหลัก — แจ้งคนหลักว่าได้กะเพิ่ม (LINE + กระดิ่งในแอป) เหมือนถูกลงกะใหม่
       เดิมรับไปเงียบๆ คนหลักไม่รู้ว่ามีงานเพิ่ม (ตรวจ 11 พ.ย. 2569) */
    if (removed.moved?.length) {
      await notifySafely('team-remove-handover', () =>
        caseEvents.onVisitsAdded(req.params.id, new Set(), { added: removed.moved.length, visits: removed.moved }),
      );
    }
    res.json(await repo.listTeam(req.params.id));
  }),
);

/** ยกเลิกการจับคู่ — เคสกลับไปเป็น 'ยังไม่จับคู่พนักงาน' */
casesRouter.post(
  '/:id/unassign',
  asyncRoute(async (req, res) => {
    if (isTerminal(req.case)) throw new ApiError(409, 'เคสนี้จบไปแล้ว');
    const result = await repo.unassign(req.params.id, req.user);
    await notifySafely('unassign', () =>
      caseEvents.onCaseStaffChanged(req.params.id, { from: req.case.assigned_to, to: result?.assigned_to ?? null }),
    );
    res.json(visible(req, result));
  }),
);

/** เริ่มให้บริการ — ต้องจับคู่พนักงานแล้วเท่านั้น */
casesRouter.post(
  '/:id/start',
  asyncRoute(async (req, res) => {
    if (req.case.status === 'in_progress') throw new ApiError(409, 'เคสนี้กำลังให้บริการอยู่แล้ว');
    if (req.case.status !== 'assigned') {
      throw new ApiError(409, 'ต้องจับคู่พนักงานให้เรียบร้อยก่อนจึงจะเริ่มให้บริการได้');
    }
    res.json(visible(req, await repo.start(req.params.id, req.user)));
  }),
);

/**
 * ปิดเคส — ถ้ายังมีกะค้างจะไม่ปิดให้ทันที ต้องยืนยันด้วย force
 * (ปิดแล้วกะที่ยังไม่ถึงวันจะถูกยกเลิก และกะที่ค้างเช็คเอาท์จะไม่มีชั่วโมง/ค่าจ้าง — ต้องรู้ก่อนกด)
 */
casesRouter.post(
  '/:id/close',
  asyncRoute(async (req, res) => {
    if (isTerminal(req.case)) throw new ApiError(409, 'เคสนี้จบไปแล้ว');

    const { end_date, force } = closeCaseSchema.parse(req.body ?? {});

    const pending = await repo.pendingShifts(req.params.id);
    if (!force && (pending.upcoming > 0 || pending.open_shifts > 0)) {
      const parts = [
        pending.upcoming > 0 && `${pending.upcoming} กะที่ยังไม่ถึงวันนัด (จะถูกยกเลิก)`,
        pending.open_shifts > 0 && `${pending.open_shifts} กะที่เช็คอินแล้วแต่ยังไม่เช็คเอาท์`,
      ].filter(Boolean);
      throw new ApiError(409, `เคสนี้ยังมีกะค้าง: ${parts.join(' · ')} — ยืนยันอีกครั้งถ้าต้องการปิด`, { pending });
    }

    res.json(visible(req, await repo.close(req.params.id, end_date, req.user)));
  }),
);

/** ยกเลิกเคส — ใช้กับเคสที่ไม่ได้เกิดขึ้นจริง/ญาติยกเลิก ต่างจากปิดเคสที่ให้บริการจบตามปกติ */
casesRouter.post(
  '/:id/cancel',
  asyncRoute(async (req, res) => {
    if (isTerminal(req.case)) throw new ApiError(409, 'เคสนี้จบไปแล้ว');
    const { reason, reason_id } = cancelSchema.parse(req.body ?? {});
    // หมวดเหตุผล → ชื่อเหตุผลนำหน้าข้อความ (ที่แสดง/ส่ง LINE อยู่แล้ว) + เก็บรหัสไว้ทำรายงาน
    const picked = await resolveReason('cancel_case', reason_id);
    const cancelled = await repo.cancel(req.params.id, reasonText(picked, reason), req.user, picked?.id ?? null);
    await syncBundleParent(cancelled); // ยกเลิกแพ็กเสริม = บรรทัดหายจากใบร่างของ Homecare
    /* ใบ Homecare ที่ระบบแก้ให้ไม่ได้ (ออกใบ/รับเงิน/แบ่งมัดจำ/แก้มือแล้ว) ยังมีค่าแพ็กนี้อยู่
       — ส่งรายชื่อกลับไปให้หน้าเว็บเด้งเตือนทันทีว่าต้องออกใบลดหนี้ (ผู้ใช้เลือก 11 พ.ย. 2569) */
    let bundleInvoices = [];
    if (cancelled?.bill_with_parent && cancelled.addon_of) {
      bundleInvoices = await invoices.invoicesHoldingBundle(cancelled.case_id, cancelled.addon_of).catch((err) => {
        console.error(`[cases] ตรวจใบ Homecare ที่ยังมีแพ็ก ${cancelled.case_id} ไม่สำเร็จ:`, err.message);
        return [];
      });
    }
    res.json({ ...visible(req, cancelled), bundle_invoices_to_credit: bundleInvoices });
  }),
);

casesRouter.post(
  '/:id/reopen',
  asyncRoute(async (req, res) => {
    if (!isTerminal(req.case)) throw new ApiError(409, 'เคสนี้ยังไม่ได้ปิดหรือยกเลิก');
    const reopened = await repo.reopen(req.params.id, req.user);
    await syncBundleParent(reopened); // เปิดแพ็กเสริมที่ยกเลิกไว้กลับมา = บรรทัดกลับเข้าใบร่างของ Homecare
    res.json(visible(req, reopened));
  }),
);

/**
 * ลบเคสถาวร — ของที่หายไปด้วยไม่ได้อยู่แค่ในตาราง cases
 *
 * case_visits เป็น ON DELETE CASCADE: เวลาเข้า–ออก รูปเซลฟี่ และค่าจ้างที่อนุมัติไปแล้วหายตามทั้งหมด
 * ส่วนใบแจ้งหนี้เป็น SET NULL: ใบยังอยู่แต่ขาดต้นทาง กดรีเฟรชไม่ได้อีกเลย
 * ทั้งสองอย่างเป็นหลักฐาน ไม่ใช่ข้อมูลชั่วคราว — ต้องให้คนกดรู้ตัวก่อน ไม่ใช่ลบเงียบๆ
 *
 * ใช้กติกาเดียวกับปิดเคส: เตือนพร้อมบอกว่าติดอะไรบ้าง แล้วยืนยันด้วย ?force=true ถ้ายังจะลบจริง
 * (ปกติควรใช้ "ยกเลิกเคส" แทน — เคสยังอยู่เป็นประวัติและกะที่ทำไปแล้วยังนับค่าจ้างตามเดิม)
 */
casesRouter.delete(
  '/:id',
  asyncRoute(async (req, res) => {
    if (req.query.force !== 'true') {
      // ตารางญาติสร้างแบบ lazy จึงต้องรับประกันว่ามีอยู่ก่อนรวมยอดผลกระทบ
      await ensureFamilyTable();
      const [related, bills] = await Promise.all([
        repo.deletionBlockers(req.params.id),
        invoices.listForCase(req.params.id),
      ]);
      const live = bills.filter((b) => b.status !== 'cancelled');

      const blockers = [
        related.attended_visits > 0 && `${related.attended_visits} กะที่เช็คอินไปแล้ว (เวลาทำงานและรูปเช็คอินจะหายไปด้วย)`,
        related.reports > 0 && `${related.reports} รายงานการดูแล${related.report_photos > 0 ? ` (มีรูป ${related.report_photos} รายงาน)` : ''}`,
        related.family_links > 0 && `สิทธิ์ญาติ ${related.family_links} ราย`,
        related.family_messages > 0 && `ข้อความญาติ/ทีม ${related.family_messages} ข้อความ`,
        live.length > 0 && `ใบแจ้งหนี้ ${live.length} ใบที่ผูกกับเคสนี้`,
      ].filter(Boolean);

      if (blockers.length > 0) {
        throw new ApiError(
          409,
          `เคสนี้มีข้อมูลที่จะหายไปด้วย: ${blockers.join(' · ')} — แนะนำให้ "ยกเลิกเคส" แทน หรือยืนยันอีกครั้งถ้าต้องการลบจริง`,
          { ...related, invoices: live.length },
        );
      }
    }

    const result = await repo.remove(req.params.id);
    if (result.reason === 'has_payouts') {
      throw new ApiError(
        409,
        `เคสนี้ปล่อยค่าจ้างไปแล้ว ${result.payouts} ก้อน — ลบเคสแล้วประวัติการจ่ายจะหายไปด้วย ให้ "ยกเลิกเคส" แทน หรือยกเลิกค่าจ้างที่ปล่อยไว้ก่อน`,
        { payouts: result.payouts },
      );
    }
    await syncBundleParent(req.case); // ลบแพ็กเสริม = บรรทัดหายจากใบร่างของ Homecare
    res.status(204).end();
  }),
);

// ---------- วันนัดให้บริการของเคส (ลงตารางว่าจะไปวันไหนบ้าง) ----------

/** เคสที่ปิด/ยกเลิกไปแล้วลงกะเพิ่มไม่ได้ — กะที่ลงไปจะไม่มีใครไปทำ และไปโผล่บนปฏิทินของพนักงาน */
function ensureSchedulable(caseRow) {
  if (isTerminal(caseRow)) {
    throw new ApiError(409, 'เคสนี้จบไปแล้ว — ต้องเปิดเคสใหม่ก่อนจึงจะลงกะเพิ่มได้');
  }
}

/**
 * คนที่จะได้กะนี้ต้องรับงานได้ — รวมกรณีไม่ระบุคน ซึ่ง repo จะเติมผู้รับผิดชอบหลักของเคสให้
 * ตรวจแค่ตอนระบุคนไม่พอ: คนหลักที่ลาออก/ถูกพักงานไปหลังจับคู่ จะได้กะใหม่ไปเงียบๆ
 * ทั้งที่เข้าระบบมาเช็คอินไม่ได้แล้ว กะนั้นจึงกลายเป็น "ขาดงาน" ที่ไม่มีใครรู้ล่วงหน้า
 */
async function ensureVisitAssignee(caseRow, assignedTo) {
  if (assignedTo) return ensureAssignable(assignedTo);
  if (!caseRow.assigned_to) return; // เคสยังไม่มีคน — กะว่างไว้ จับคู่เมื่อไหร่ระบบเติมให้เอง
  try {
    await ensureAssignable(caseRow.assigned_to);
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    throw new ApiError(
      409,
      `ผู้รับผิดชอบหลักของเคสลงกะไม่ได้แล้ว (${err.message}) — เลือกพนักงานให้กะนี้ หรือเปลี่ยนผู้รับผิดชอบหลักก่อน`,
    );
  }
}

casesRouter.get(
  '/:id/visits',
  asyncRoute(async (req, res) => res.json(await repo.listVisits(req.params.id))),
);

/** สิทธิ์แพ็กกายภาพของเคส — ซื้อกี่ครั้ง ลงนัดแล้ว/ไปแล้วกี่ครั้ง เหลือเท่าไร หมดอายุวันไหน · เคส Homecare = null */
casesRouter.get(
  '/:id/physio-quota',
  asyncRoute(async (req, res) => res.json(await repo.physioQuota(req.params.id))),
);

/**
 * รวมแพ็กกายภาพเสริมที่เปิดแยกไว้ เข้าเป็นส่วนหนึ่งของเคส Homecare (ดร.ธงชัย 9 พ.ย. 2569 "รวมกันเป็นเคสเดียว ยึด homecare เป็นหลัก")
 * หลังรวม: ไม่ขึ้นเป็นแถวแยกในรายการเคส/ตัวนับ · เก็บเงินเป็นบรรทัดในใบของ Homecare · ใบร่างของแพ็กเองถูกลบ
 * นัด/ค่าจ้าง/จำนวนครั้งยังอยู่ที่เคสกายภาพเหมือนเดิม (เปิดจากป๊อปอัปของเคส Homecare)
 * รวมไม่ได้เมื่อ: แพ็กออกใบ/รับเงินไปแล้ว · ใบ Homecare ออก/แบ่งงวด/แก้มือไปแล้วจนรับบรรทัดเพิ่มไม่ได้
 */
casesRouter.post(
  '/:id/bundle',
  asyncRoute(async (req, res) => {
    const c = req.case;
    if (!c.addon_of) throw new ApiError(400, 'เคสนี้ไม่ใช่แพ็กกายภาพเสริมของเคส Homecare');
    if (c.bill_with_parent) return res.json(visible(req, c));
    if (c.status === 'cancelled') throw new ApiError(409, 'แพ็กนี้ถูกยกเลิกไปแล้ว');
    const parent = await repo.findById(c.addon_of);
    if (!parent || ['closed', 'cancelled'].includes(parent.status)) {
      throw new ApiError(409, 'เคส Homecare ปิดหรือยกเลิกไปแล้ว — รวมแพ็กเข้าไม่ได้');
    }

    // ใบของแพ็กเองต้องยังเป็นร่างที่ไม่มีเงินเข้า — ใบที่ออก/รับเงินแล้วเป็นเอกสารจริง ลบทิ้งเพื่อย้ายไปรวมไม่ได้
    const own = (await invoices.listForCase(c.case_id)).filter((i) => i.status !== 'cancelled');
    const blocking = own.find((i) => i.status !== 'draft' || Number(i.paid_amount) > 0);
    if (blocking) {
      throw new ApiError(
        409,
        `แพ็กนี้มีใบแจ้งหนี้ ${blocking.invoice_id} ที่ออกหรือรับเงินไปแล้ว — รวมเข้าเคส Homecare ไม่ได้ (เก็บเงินแยกต่อไป)`,
      );
    }

    const undo = async (message) => {
      await repo.setBillWithParent(c.case_id, false, req.user);
      await invoices.syncOpenFromCase(parent, await resolvePayer(parent)).catch(() => {});
      throw new ApiError(409, message);
    };

    await repo.setBillWithParent(c.case_id, true, req.user);
    const synced = await syncBundleParent({ ...c, bill_with_parent: true });
    if (!synced || !(await invoices.bundleCovered(c.case_id))) {
      await undo('ใบแจ้งหนี้ของเคส Homecare ออก/แบ่งงวด/แก้ไว้แล้ว จึงเพิ่มบรรทัดแพ็กนี้ไม่ได้ — เก็บเงินแยกต่อไป');
    }
    for (const inv of own) {
      const removed = await invoices.remove(inv.invoice_id);
      if (removed?.reason) await undo(`ลบใบร่าง ${inv.invoice_id} ของแพ็กนี้ไม่ได้ — ยังไม่ได้รวม ลองใหม่อีกครั้ง`);
    }
    const merged = await repo.setBillWithParent(c.case_id, true, req.user,
      `รวมเข้าเคส Homecare (${caseCode(c.addon_of)}) — เก็บเงินเป็นบรรทัดในใบแจ้งหนี้ของ Homecare`
        + (own.length ? ` · ลบใบร่างของแพ็ก ${own.map((i) => i.invoice_id).join(', ')}` : ''));
    res.json(visible(req, merged));
  }),
);

/** เคส Homecare ของผู้รับบริการคนเดียวกันที่เคสกายภาพนี้ (เปิดแยกไว้) ผูกเป็นแพ็กเสริมได้ — ว่าง = ผูกไม่ได้ */
casesRouter.get(
  '/:id/addon-parents',
  asyncRoute(async (req, res) => res.json(await repo.addonParentCandidates(req.case.case_id))),
);

/** จากเคส Homecare: เคสกายภาพของผู้รับบริการคนเดียวกันที่เปิดแยกไว้และยังไม่ผูก — ผูกเข้าเคสนี้ได้ */
casesRouter.get(
  '/:id/linkable-addons',
  asyncRoute(async (req, res) => res.json(await repo.linkableAddons(req.case.case_id))),
);

/**
 * ผูกเคสกายภาพที่เปิดแยกไว้ เป็นแพ็กเสริมของเคส Homecare (ผู้ใช้ขอ 10 พ.ย. 2569)
 * หลังผูก: รายการเคสโชว์ในแถวเดียวกับเคส Homecare · ใบแจ้งหนี้ยังแยกเหมือนเดิม (รวมใบใช้ /bundle ต่อ)
 */
casesRouter.post(
  '/:id/link-addon',
  asyncRoute(async (req, res) => {
    const parentId = String(req.body?.parent_id ?? '').trim();
    if (!parentId) throw new ApiError(400, 'กรุณาเลือกเคส Homecare ที่จะผูก');
    res.json(visible(req, await repo.linkAddon(req.case.case_id, parentId, req.user)));
  }),
);

/** ยกเลิกการผูกแพ็กกายภาพเสริม (ผูกผิด) — เฉพาะแพ็กใบแยก · ดู unlinkAddon ใน repo.js */
casesRouter.post(
  '/:id/unlink-addon',
  asyncRoute(async (req, res) => res.json(visible(req, await repo.unlinkAddon(req.case.case_id, req.user)))),
);

/** แพ็กกายภาพเสริมที่ซื้อเพิ่มในเคส Homecare นี้ (แต่ละแพ็กเป็นเคสกายภาพแยก ผูกด้วย addon_of) */
casesRouter.get(
  '/:id/physio-addons',
  asyncRoute(async (req, res) => res.json(await repo.physioAddons(req.case.case_id))),
);

casesRouter.post(
  '/:id/visits',
  asyncRoute(async (req, res) => {
    ensureSchedulable(req.case);
    const input = createVisitSchema.parse(req.body);
    await ensureVisitAssignee(req.case, input.assigned_to);
    const before = await caseEvents.visitIdsOf(req.params.id);
    const result = await repo.addVisit(req.params.id, input);
    await notifySafely('visit-add', () => caseEvents.onVisitsAdded(req.params.id, before, result));
    res.status(201).json(result);
  }),
);

/** ลงกะหลายวันในครั้งเดียว (วันที่เลือกไว้ หรือทั้งช่วง) — คืนกะทั้งหมด + จำนวนที่เพิ่ม/ข้าม + กะที่ชนกัน */
casesRouter.post(
  '/:id/visits/bulk',
  asyncRoute(async (req, res) => {
    ensureSchedulable(req.case);
    const input = bulkVisitSchema.parse(req.body);
    /* ลงนัดแล้วส่งให้พาร์ทเนอร์เลย (21 พ.ย. 2569) — ตรวจบริษัทก่อน ไม่ผ่านผู้รับผิดชอบเคส แล้วแจ้งหัวหน้าบริษัทครั้งเดียว */
    if (input.partner_id) {
      const send = await partners.prepareSend(input.partner_id, partners.caseKindOf(req.case));
      const result = await repo.addVisits(req.params.id, input.dates, {
        ...input, assigned_to: null,
        partner: {
          partner_id: send.partner.partner_id, ...partners.partnerRateOf(send.partner, req.case.pkg_english), sent_by: req.user.employee_id,
          after: (tx, ids) => partners.afterBulkSend(tx, req.params.id, ids, send, req.user),
        },
      });
      return res.status(201).json(result);
    }
    await ensureVisitAssignee(req.case, input.assigned_to);
    const before = await caseEvents.visitIdsOf(req.params.id);
    const result = await repo.addVisits(req.params.id, input.dates, input);
    await notifySafely('visits-bulk', () => caseEvents.onVisitsAdded(req.params.id, before, result));
    res.status(201).json(result);
  }),
);

/**
 * เวลาที่นักกายภาพของเคสนี้เสนอ (cases/proposals.js · 30 พ.ย. 2569)
 *   GET  /:id/proposals                     รออนุมัติของเคสนี้
 *   POST /:id/proposals/:pid/approve        ยืนยัน = ลงนัดให้นักกายภาพคนนั้นทันที (นับแพ็ก + แจ้งเตือนนัดตามปกติ)
 *   POST /:id/proposals/:pid/reject         { reason? } ไม่อนุมัติ — แจ้งนักกายภาพในกระดิ่ง
 */
casesRouter.get(
  '/:id/proposals',
  asyncRoute(async (req, res) => res.json(await proposals.listPending({ caseId: req.params.id }))),
);

const proposalIdOf = (req) => {
  const id = Number(req.params.pid);
  if (!Number.isInteger(id) || id <= 0) throw notFound('ไม่พบข้อเสนอนี้');
  return id;
};

casesRouter.post(
  '/:id/proposals/:pid/approve',
  asyncRoute(async (req, res) => {
    ensureSchedulable(req.case);
    const id = proposalIdOf(req);
    const pending = (await proposals.listPending({ caseId: req.params.id })).find((p) => p.proposal_id === id);
    if (pending) await ensureAssignable(pending.employee_id);
    const before = await caseEvents.visitIdsOf(req.params.id);
    const result = await proposals.approve(req.params.id, id, req.user);
    await notifySafely('proposal-approve', () => caseEvents.onVisitsAdded(req.params.id, before, result));
    res.json(result);
  }),
);

casesRouter.post(
  '/:id/proposals/:pid/reject',
  asyncRoute(async (req, res) => {
    const reason = String(req.body?.reason ?? '').trim().slice(0, 300) || null;
    const row = await proposals.reject(req.params.id, proposalIdOf(req), req.user, reason);
    await notifySafely('proposal-reject', () => inbox.inboxProposalRejected(row, req.case.client_name));
    res.json(row);
  }),
);

/** ตรวจก่อนบันทึกว่าวันที่เลือกไว้ชนกับงานอื่นของคนนั้นไหม — ไม่เขียนอะไรลงฐานข้อมูล */
casesRouter.post(
  '/:id/visits/preview',
  asyncRoute(async (req, res) => {
    const input = previewVisitsSchema.parse(req.body);
    res.json(await repo.previewVisits(req.params.id, input));
  }),
);

/**
 * ลบกะหลายวัน — ?dates=YYYY-MM-DD,YYYY-MM-DD หรือ ?from=&to=
 * ข้ามกะที่เช็คอินไปแล้วเสมอ (เป็นบันทึกการทำงานจริง) · นัดที่เลยวันแล้วลบได้แต่ไม่แจ้งใคร
 * ?notify_family=0 = แจ้งยกเลิกเฉพาะพนักงาน ไม่ส่งถึงญาติ (15 ธ.ค. 2569)
 */
casesRouter.delete(
  '/:id/visits',
  asyncRoute(async (req, res) => {
    const { dates } = visitRangeSchema.parse({
      dates: req.query.dates ? String(req.query.dates).split(',') : undefined,
      from: req.query.from,
      to: req.query.to,
    });
    // ?employee= ลบเฉพาะนัดของคนนี้ — เคสหลายคน ลบตารางของคนหนึ่งต้องไม่กวาดนัดของอีกคนในวันเดียวกันไปด้วย
    const employee = typeof req.query.employee === 'string' && req.query.employee ? req.query.employee : null;
    const notifyFamily = req.query.notify_family !== '0' && req.query.notify_family !== 'false';
    res.json(await repo.removeVisitsOn(req.params.id, dates, req.user, employee, { notifyFamily }));
  }),
);

/**
 * ยกเลิกนัดที่ยังไม่ถึงวันทั้งหมดของเคส (ผู้ใช้ขอ 19 พ.ย. 2569) — body { reason?, reason_id?, employee? }
 * แจ้งยกเลิกทาง LINE รายนัดพร้อมเหตุผล เหมือนปุ่มยกเลิกทีละนัด · คืน { visits, deleted, kept }
 */
casesRouter.post(
  '/:id/visits/cancel-upcoming',
  asyncRoute(async (req, res) => {
    const { reason, reason_id, notify_family } = cancelSchema.parse(req.body ?? {});
    const picked = await resolveReason('cancel_visit', reason_id);
    const text = (reasonText(picked, reason) ?? '').trim().slice(0, 300) || null;
    if (!text) throw new ApiError(400, 'กรุณาระบุเหตุผลที่ยกเลิก — ส่งไปกับข้อความแจ้งพนักงานและญาติ');
    const employee = typeof req.body?.employee === 'string' && req.body.employee ? req.body.employee : null;
    res.json(await repo.removeUpcomingVisits(req.params.id, req.user, { reason: text, employeeId: employee, notifyFamily: notify_family !== false }));
  }),
);

casesRouter.patch(
  '/:id/visits/:visitId',
  asyncRoute(async (req, res) => {
    const input = updateVisitSchema.parse(req.body);
    // ยกเลิกนัดพร้อมหมวดเหตุผล — ชื่อเหตุผลนำหน้าหมายเหตุ (ต่อท้ายโน้ตของกะ + ข้อความแจ้ง LINE) · เก็บรหัสในกะ
    if (input.cancel_reason_id != null) {
      const picked = await resolveReason('cancel_visit', input.cancel_reason_id);
      input.cancel_reason = reasonText(picked, input.cancel_reason);
      input.cancel_reason_id = picked.id;
    }
    /* ตรวจเฉพาะตอน "เปลี่ยนคน" — กะเก่าที่ลงให้คนที่ตอนนี้รับงานไม่ได้แล้ว (ลาออก/สายสำนักงาน)
       ยังต้องแก้หมายเหตุ/สถานะได้ หน้าเว็บส่งทั้งฟอร์มมา ถ้าเช็คทุกครั้งกะพวกนั้นจะแก้อะไรไม่ได้เลย */
    if (input.assigned_to) {
      const visit = await repo.findVisit(Number(req.params.visitId));
      if (visit && visit.assigned_to !== input.assigned_to) await ensureAssignable(input.assigned_to);
    }
    /* กติกาที่ขึ้นกับสถานะ (เช็คอินแล้ว / เคสจบแล้ว / ปล่อยเงินแล้ว) ตรวจใน repo หลังล็อกเคสและกะ
       ตรวจที่นี่จะเป็นของเก่าได้ — ระหว่างนั้นอาจมีคนเช็คอินหรือปิดเคสไปแล้ว */
    res.json(await repo.updateVisit(req.params.id, Number(req.params.visitId), input, req.user));
  }),
);

/**
 * ลบกะทีละใบ — กะที่เช็คอินไปแล้วลบไม่ได้ (กติกาเดียวกับการลบเป็นช่วงใน removeVisitsOn)
 * ถ้าลงเวลาผิดให้ใช้ /adjust แก้เวลา หรือเปลี่ยนสถานะกะเป็น "ยกเลิก" แทนการลบทิ้ง
 * body { reason?, notify_family? } — notify_family: false = แจ้งเฉพาะพนักงาน · นัดที่เลยวันแล้วลบเงียบเสมอ (15 ธ.ค. 2569)
 */
casesRouter.delete(
  '/:id/visits/:visitId',
  asyncRoute(async (req, res) => {
    const visitId = Number(req.params.visitId);
    // หมายเหตุที่ส่งไปกับข้อความแจ้งยกเลิกนัด (ไม่บังคับ — เรียกแบบเดิมไม่มี body ก็ลบได้)
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) || null : null;
    const notifyFamily = req.body?.notify_family !== false;
    const deleted = await repo.removeVisit(req.params.id, visitId, req.user, reason, { notifyFamily });

    if (!deleted) {
      const visit = await repo.findVisit(visitId);
      if (!visit || visit.case_id !== req.params.id) throw notFound('ไม่พบกะนี้');
      throw new ApiError(
        409,
        'กะนี้เช็คเอาท์แล้ว หรือกำลังทำอยู่วันนี้ ลบไม่ได้ — เป็นบันทึกการทำงานจริงและเป็นฐานค่าจ้าง (ถ้าลงผิดให้แก้เวลา หรือเปลี่ยนสถานะเป็นยกเลิก)',
      );
    }

    res.json(await repo.listVisits(req.params.id));
  }),
);

/**
 * ย้ายกะจากหน้าปฏิทิน (วัน และ/หรือ ช่องเวลา) — เข้มกว่า PATCH ทั่วไป (ซึ่งแก้บันทึกย้อนหลังได้) เพราะเป็นการเลื่อนนัดจริง:
 * ย้ายได้เฉพาะกะที่ยังรอเช็คอิน ยังไม่เลยวันนัด และวัน-เวลาใหม่ต้องไม่อยู่ในอดีต
 * กะที่ขาดงานแล้วไม่ให้ย้าย — ประวัติขาดงานของคนเดิมจะหายไป
 * ที่เหลือ (ล็อกเคส · ประวัติเคส · ล้างธงเตือน · แจ้ง LINE ว่าเลื่อนนัด) ทำใน repo.updateVisit ตามเดิม
 * ตอบ conflicts = งานอื่นของพนักงานคนเดียวกันที่ชนวันเวลาใหม่ (เตือน ไม่บล็อก เหมือนตอนลงกะ)
 */
casesRouter.post(
  '/:id/visits/:visitId/move',
  asyncRoute(async (req, res) => {
    const input = moveVisitSchema.parse(req.body);
    const to = input.visit_date;
    const visitId = Number(req.params.visitId);
    const visit = await repo.findVisit(visitId);
    if (!visit || visit.case_id !== req.params.id) throw notFound('ไม่พบกะนี้');
    ensureSchedulable(req.case);
    if (visit.visit_status !== 'scheduled' || visit.check_in_at) {
      throw new ApiError(409, 'ย้ายได้เฉพาะกะที่ยังรอเช็คอิน');
    }
    const now = await repo.serverNowTH();
    if (visit.visit_date < now.date) throw new ApiError(409, 'กะนี้เลยวันนัดมาแล้ว ย้ายจากปฏิทินไม่ได้');
    if (to < now.date) throw new ApiError(409, 'ย้ายไปวันที่ผ่านมาแล้วไม่ได้');
    const start = input.planned_start ?? visit.planned_start;
    if (to === now.date && start && start < now.time) {
      throw new ApiError(409, `เวลา ${start} ของวันนี้ผ่านไปแล้ว — เลือกช่วงเวลาที่ยังไม่ถึง`);
    }

    const change = { visit_date: to };
    if (input.planned_start !== undefined) change.planned_start = input.planned_start;
    if (input.planned_end !== undefined) change.planned_end = input.planned_end;
    const same = Object.entries(change).every(([k, v]) => (v ?? null) === (visit[k] ?? null));
    if (same) return res.json({ visit_id: visitId, ...change, conflicts: [] });

    await repo.updateVisit(req.params.id, visitId, change, req.user);
    res.json({ visit_id: visitId, ...change, conflicts: await repo.visitConflicts([visitId]) });
  }),
);

/**
 * แอดมินกดส่งเตือนนัดทาง LINE เอง (พนักงานที่ไปกะนั้น + ญาติของเคส) — เข้าคิว case_event_outbox
 * ส่งจริงเมื่อ chat.kinorigin.com มารับคิว · ตอบจำนวนข้อความที่เข้าคิวเพื่อให้หน้าเว็บบอกผลตรงๆ
 */
casesRouter.post(
  '/:id/visits/:visitId/remind',
  asyncRoute(async (req, res) => {
    const result = await caseEvents.queueManualReminder(req.params.id, Number(req.params.visitId), req.user);
    if (result.error === 'not_found') throw notFound('ไม่พบกะนี้');
    if (result.error === 'not_open') {
      throw new ApiError(409, 'ส่งเตือนได้เฉพาะกะที่ยังไม่ถึงเวลาหรือยังไม่เช็คอิน และเคสยังไม่ปิด');
    }
    if (result.duplicate) throw new ApiError(429, 'เพิ่งส่งเตือนกะนี้ไป กรุณารอ 1 นาทีก่อนส่งซ้ำ');
    if (!result.staff && !result.family) {
      throw new ApiError(409, 'ยังไม่มีผู้รับที่ผูก LINE — ทั้งพนักงานของกะนี้และญาติของเคส');
    }
    res.json(result);
  }),
);

/** admin แก้กะที่เช็คอินผิดพลาด (ปิดกะค้าง / แก้เวลา / เคลียร์ธงนอกพื้นที่) — บันทึกผู้แก้ */
casesRouter.patch(
  '/:id/visits/:visitId/adjust',
  asyncRoute(async (req, res) => {
    const visitId = Number(req.params.visitId);
    const input = adjustVisitSchema.parse(req.body);

    /* schema ตรวจได้เฉพาะตอนส่งเวลามาครบคู่ — ส่งมาช่องเดียว (เช่น ปิดกะค้างโดยลงแค่เวลาออก)
       ต้องเทียบกับค่าที่มีอยู่จริง ไม่งั้นยังลงเวลาออกก่อนเวลาเข้าได้อยู่ดี
       กะที่ทำงานติดลบจะไปหักชั่วโมงของกะอื่นในเดือนเดียวกัน เพราะสรุปค่าตอบแทนรวมเป็นก้อนเดียว */
    const current = await repo.findVisit(visitId);
    if (!current || current.case_id !== req.params.id) throw notFound('ไม่พบกะนี้');

    const nextIn = 'check_in_at' in input ? input.check_in_at : current.check_in_at;
    const nextOut = 'check_out_at' in input ? input.check_out_at : current.check_out_at;

    /* new Date(x).getTime() ไม่ใช่ Date.parse(x) — ค่าที่มาจาก DB เป็น object Date อยู่แล้ว
       ส่ง object เข้า Date.parse มันจะแปลงเป็นข้อความก่อน ซึ่งทิ้งมิลลิวินาที
       เทียบข้ามชนิด (ของใหม่เป็นข้อความเต็มความละเอียด ของเดิมถูกปัด) จึงพลาดได้ในช่วงวินาทีเดียวกัน */
    const ms = (t) => new Date(t).getTime();
    if (nextIn && nextOut && ms(nextOut) <= ms(nextIn)) {
      throw new ApiError(400, 'เวลาออกต้องมาหลังเวลาเข้า');
    }

    const adjusted = await repo.adjustVisit(req.params.id, visitId, input, req.user);
    if (adjusted?.reason === 'not_found') throw notFound('ไม่พบกะนี้');
    /* เงินของเคสนี้ถูกปล่อยไปแล้ว — ตัวเลขชั่วโมง/กะคือที่มาของยอดบนสลิป ขยับทีหลังไม่ได้
       บอกทางออกไปด้วย ไม่งั้นคนที่ลงเวลาผิดจริงๆ จะไม่รู้ว่าต้องทำยังไงต่อ */
    if (adjusted?.reason === 'pay_released') {
      throw new ApiError(
        409,
        'เคสนี้ปล่อยค่าจ้างไปแล้ว แก้เวลา/สถานะของกะไม่ได้ — ถอนงวดที่ปล่อยคืนที่แท็บ "ปล่อยค่าจ้าง" ก่อน แล้วค่อยแก้',
      );
    }
    res.json(adjusted);
  }),
);

/** รูปเซลฟี่เช็คอินของกะ — ให้ admin เปิดดูยืนยันว่าพนักงานอยู่หน้างานจริง */
casesRouter.get(
  '/:id/visits/:visitId/photo',
  asyncRoute(async (req, res, next) => {
    // ส่ง :id ไปกรองด้วย — กะของเคสอื่นต้องไม่หลุดออกทาง path ของเคสนี้
    const row = await repo.findVisitPhoto(Number(req.params.visitId), req.params.id);
    if (!row) return next(notFound('กะนี้ไม่มีรูปเช็คอิน'));
    res.setHeader('Content-Type', row.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(row.data);
  }),
);

// ---------- รายงานอาการผู้รับบริการ (case_reports) ----------

/**
 * แก้รายงานหนึ่งใบ — ใช้ร่วมกับเส้นของพนักงานภาคสนาม (my/routes.js)
 * กติกา "ต้องเหลือเนื้อหาอย่างน้อยหนึ่งช่อง" ต้องเป็นชุดเดียวกันทั้งสองทาง ไม่งั้นทางหนึ่งจะรอด
 *
 * ตรวจกับผลลัพธ์หลังรวมของเดิม ไม่ใช่กับเฉพาะช่องที่ส่งมา — ส่ง symptoms: null มาช่องเดียว
 * เพื่อล้างข้อความทิ้ง ก็ทำให้รายงานทั้งใบว่างได้เหมือนกัน (zod มองไม่เห็นเพราะไม่รู้ของเดิม)
 */
/**
 * กะที่รายงานอ้างถึงต้องอยู่ในเคสเดียวกัน — ใช้ร่วมกับเส้นของพนักงานภาคสนาม
 * zod ตรวจให้ไม่ได้เพราะต้องถามฐานข้อมูล และถ้าไม่ตรวจ รายงานจะไปเกาะกะของเคสอื่นได้
 * (แล้วหน้าเคสนั้นจะขึ้น "ครั้งที่ 3" ของนัดที่ไม่เกี่ยวอะไรกันเลย)
 */
export async function ensureVisitInCase(caseId, visitId) {
  if (visitId == null) return;
  const visit = await repo.findVisit(visitId);
  if (!visit || visit.case_id !== caseId) {
    throw new ApiError(400, 'กะที่ระบุไม่ได้อยู่ในเคสนี้');
  }
}

export async function editReport(caseId, report, input) {
  /* รูปแผลที่บันทึกไว้แล้วอยู่ในคอลัมน์ wound_photo_data/has_wound_photo — ไม่ใช่ช่อง `wound_photo`
     ที่ hasReportContent มองหา (ช่องนั้นมีเฉพาะตอน "ส่งรูปใหม่เข้ามา")
     ใบที่มีแต่รูปแผล ไม่มีข้อความเลย จึงถูกนับว่า "ว่าง" ตอนแก้ แล้วแก้วันที่/กะ/ประเภทไม่ได้
     ทั้งที่รูปยังอยู่ — ระบบตอบว่า "รายงานต้องมีข้อมูลอย่างน้อยหนึ่งช่อง" ซึ่งไม่จริง
     ส่ง wound_photo: null มาเอง (= สั่งลบรูป) ยังทับค่านี้และถูกนับว่าว่างตามเดิม ซึ่งถูกต้องแล้ว */
  /* รูปแนบที่ยังเหลืออยู่หลังลบตามที่สั่ง — นับเป็นเนื้อหาด้วย (ใบที่มีแต่รูปต้องแก้วันที่/ประเภทได้) */
  const removed = new Set(input.remove_image_ids ?? []);
  const keptImages = (report.image_ids ?? []).filter((id) => !removed.has(id)).length;
  const withStoredPhoto = { ...report, image_count: keptImages, wound_photo: report.has_wound_photo ? 'kept' : null };
  if (!hasReportContent({ ...withStoredPhoto, ...input })) {
    throw new ApiError(400, 'รายงานต้องมีข้อมูลอย่างน้อยหนึ่งช่อง — ถ้าต้องการลบทั้งใบให้กดลบรายงาน');
  }
  return repo.updateReport(caseId, report.report_id, input);
}

casesRouter.get(
  '/:id/reports',
  asyncRoute(async (req, res) => {
    const query = reportQuerySchema.parse(req.query);
    // ส่งรายการเดือนไปด้วยทุกครั้ง — เป็น GROUP BY เล็กๆ ที่ทำให้หน้าเว็บไม่ต้องยิงเส้นที่สอง
    const [pageData, months] = await Promise.all([
      repo.listReports(req.params.id, query),
      repo.reportMonths(req.params.id),
    ]);
    res.json({ ...pageData, months });
  }),
);

casesRouter.post(
  '/:id/reports',
  asyncRoute(async (req, res) => {
    const input = createReportSchema.parse(req.body ?? {});
    await ensureVisitInCase(req.params.id, input.visit_id);
    res.status(201).json(await repo.addReport(req.params.id, input, req.user));
  }),
);

casesRouter.patch(
  '/:id/reports/:reportId',
  asyncRoute(async (req, res) => {
    const report = await repo.findReport(req.params.id, Number(req.params.reportId));
    if (!report) throw notFound('ไม่พบรายงานนี้');

    const input = updateReportSchema.parse(req.body ?? {});
    await ensureVisitInCase(req.params.id, input.visit_id);
    res.json(await editReport(req.params.id, report, input));
  }),
);

/** รูปแนบรายงาน (หลายรูป) — ส่งไฟล์ตรงๆ ให้แท็ก <img> เรียกได้ */
casesRouter.get(
  '/:id/reports/:reportId/images/:imageId',
  asyncRoute(async (req, res, next) => {
    const row = await repo.findReportImage(req.params.id, Number(req.params.reportId), Number(req.params.imageId));
    if (!row) return next(notFound('ไม่พบรูปนี้'));
    res.setHeader('Content-Type', row.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(row.data);
  }),
);

/** รูปแผลที่แนบมากับรายงาน — ส่งไฟล์ออกไปตรงๆ ให้แท็ก <img> เรียกได้ (คุกกี้ session ไปเอง) */
casesRouter.get(
  '/:id/reports/:reportId/photo',
  asyncRoute(async (req, res, next) => {
    // กรอง :id ด้วยเสมอ — รูปของเคสอื่นต้องไม่หลุดออกทาง path ของเคสนี้
    const row = await repo.findReportPhoto(Number(req.params.reportId), req.params.id);
    if (!row) return next(notFound('รายงานนี้ไม่มีรูปแผล'));
    res.setHeader('Content-Type', row.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(row.data);
  }),
);

/**
 * ลบรายงานถาวร — เป็นบันทึกทางการแพทย์ จึงเปิดให้เฉพาะฝั่งหลังบ้าน (พนักงานภาคสนามลบของตัวเองไม่ได้)
 * กรอกผิดให้แก้ที่ใบเดิม ซึ่งเหลือ updated_at ไว้ให้เห็นว่าถูกแก้เมื่อไหร่
 */
casesRouter.delete(
  '/:id/reports/:reportId',
  asyncRoute(async (req, res) => {
    const deleted = await repo.removeReport(req.params.id, Number(req.params.reportId));
    if (!deleted) throw notFound('ไม่พบรายงานนี้');
    res.status(204).end();
  }),
);

export async function ensureAssignable(employeeId) {
  const employee = await employees.findById(employeeId);
  if (!employee) throw new ApiError(400, `ไม่พบพนักงานรหัส ${employeeId}`);

  if (!ASSIGNABLE_STATUSES.includes(employee.status)) {
    throw new ApiError(
      409,
      `${employee.first_name} ${employee.last_name} รับเคสไม่ได้ เพราะสถานะปัจจุบันคือ "${employee.status}"`,
    );
  }
  /* คนของพาร์ทเนอร์ (partners/ · 21 พ.ย. 2569) รับงานผ่าน "ส่งกะให้พาร์ทเนอร์" เท่านั้น — หัวหน้าบริษัทเลือกคนเอง
     จับคู่ตรงจากหลังบ้าน KIN = ข้ามบริษัทเขา และคนนี้จะเข้าไปอยู่ในการแบ่งค่าจ้างของเคสด้วย */
  if (employee.partner_id) {
    throw new ApiError(409, `${employee.first_name} ${employee.last_name} เป็นพนักงานของพาร์ทเนอร์ — ส่งกะให้บริษัทพาร์ทเนอร์แล้วให้หัวหน้าเลือกคนแทน`);
  }
  // กันที่ server ด้วย ไม่ใช่แค่ซ่อนใน dropdown — endpoint เรียกตรงได้
  if (!FRONT_POSITIONS.includes(employee.position)) {
    throw new ApiError(
      409,
      `${employee.first_name} ${employee.last_name} เป็นพนักงานสายสำนักงาน — รับเคส/ลงกะได้เฉพาะ CG, NA, PN, RN และสายบำบัด`,
    );
  }
}
