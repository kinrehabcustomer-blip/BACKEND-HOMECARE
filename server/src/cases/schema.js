import { z } from 'zod';
import { zodDate, zodPastDate } from '../lib/dates.js';
// ตัวตรวจรูปแบบ data URL — ตัวเดียวกับรูปพนักงาน/ใบรับรอง/เซลฟี่เช็คอิน (รูปแผลในรายงานใช้ร่วม)
import { imageSchema } from '../employees/schema.js';
import { patientCode } from '../patients/schema.js';

export const CASE_TYPES = [
  'elderly_care',
  'bedridden_care',
  'post_op_care',
  'physiotherapy',
  'wound_care',
  'hospital_watch',
  'medical_escort',
  'other',
];

export const CASE_STATUSES = ['unassigned', 'assigned', 'in_progress', 'closed', 'cancelled'];

/* สถานะที่แสดงของเคสที่จับคู่แล้ว — คิดจากวันเริ่ม/วันสิ้นสุดที่กรอก ไม่ได้กดปุ่มเริ่มเอง (ดร.ธงชัย 28 ต.ค. 2569)
   ไม่ใช่สถานะใน DB (assigned/in_progress ยังอยู่เหมือนเดิม — server หลายจุดใช้สองค่านี้ร่วมกัน)
   เกณฑ์อยู่ที่ CASE_STAGE_SQL ใน cases/repo.js · ฝั่งหน้าเว็บคือ caseStage ใน client/src/labels.js */
/* partner = ยังไม่มีพนักงาน KIN แต่ส่งนัดให้บริษัทพาร์ทเนอร์แล้ว (11 ธ.ค. 2569) — ไม่นับเป็น "ยังไม่จับคู่พนักงาน" */
export const CASE_STAGES = ['partner', 'pending_start', 'active', 'awaiting_close'];

// วันที่ต้องมีอยู่จริงในปฏิทิน ไม่ใช่แค่รูปแบบถูก (2026-02-31 เคยผ่านได้ — ดู lib/dates.js)
const date = zodDate(z);
/* วันที่ของเหตุการณ์ที่เกิดไปแล้ว — ห้ามเป็นอนาคต (ตรวจรอบ 16)
   ใช้กับวันที่ของรายงานการดูแล ไม่ใช่กับ visit_date ที่ต้องลงกะล่วงหน้าได้ตามปกติ */
const pastDate = zodPastDate(z);
const optionalText = z.string().trim().max(500).optional().nullable();
const optionalLongText = z.string().trim().max(2000).optional().nullable(); // อาการ/โรคประจำตัว เขียนยาวได้

export const SERVICE_KINDS = ['homecare', 'physio'];

/* รหัสเคสไม่ได้กรอกเองแล้ว — server ตั้งจากรหัสผู้รับบริการ (KN) ของเคส ดู cases/caseCode.js
   case_id ที่ส่งมาใน body จึงถูกตัดทิ้งเงียบๆ (zod ไม่รับคีย์ที่ไม่ได้ประกาศ) */

/* ชื่อที่เก็บแทนเมื่อเปิดเคสโดยรู้แค่ผู้ว่าจ้าง (ญาติโทรมาจองก่อน ยังไม่บอกชื่อผู้รับบริการ)
   คอลัมน์ client_name เป็น NOT NULL และถูกใช้ทั่วระบบ (ชื่อเคส/ค้นหา/ใบแจ้งหนี้) — เติมคำนี้แทนการปล่อยว่าง
   หน้าแก้เคสแปลงกลับเป็นช่องว่างให้กรอกชื่อจริงทีหลัง */
export const PATIENT_PENDING = 'ยังไม่ระบุผู้รับบริการ';

const caseFields = z.object({
  // ชื่อเคสถูกสร้างอัตโนมัติจากแพ็คเกจ + ชื่อผู้รับบริการ (ไม่มีช่องให้กรอกแล้ว) — รับค่าที่ส่งมาได้แต่ไม่บังคับ
  title: z.string().trim().max(200).optional().nullable(),
  /* ประเภทเคสไม่มีช่องให้เลือกแล้ว (เหลือแค่ประเภทบริการ) — server ตั้งให้เองจากประเภทบริการ
     (ดู caseTypeForService ใน cases/repo.js) · ยังรับค่าที่ส่งมาได้เผื่อเครื่องมือที่เรียก API ตรง */
  case_type: z.enum(CASE_TYPES, { errorMap: () => ({ message: 'ประเภทเคสไม่ถูกต้อง' }) }).optional(),

  // ลูกค้าที่เคสนี้ให้บริการ — เลือกแล้วระบบเติมข้อมูลผู้รับบริการด้านล่างให้อัตโนมัติ (เว้นว่างได้)
  customer_id: z.string().trim().optional().nullable(),
  // ผู้รับการดูแล (แฟ้มถาวรใน patients) — ผูกเมื่อเปิดเคสจากหน้าผู้รับบริการ (เว้นว่างได้)
  patient_id: z.string().trim().optional().nullable(),

  // สายบริการที่เลือก: 'homecare' ใช้ตารางเรท (เกรด+รูปแบบ+ระดับ) | 'physio' ใช้แพ็คเกจกายภาพบำบัด (เว้นว่างได้ = ไม่ระบุบริการ)
  service_kind: z.enum(SERVICE_KINDS, { errorMap: () => ({ message: 'สายบริการไม่ถูกต้อง' }) }).optional().nullable(),

  // [homecare] เลือกเกรด + รูปแบบ + ระดับพนักงาน แล้วระบบเติมค่าจ้างจากค่าบริการให้
  pkg_grade_id: z.number().int().optional().nullable(), // ว่างได้ถ้ารูปแบบไม่อิงเกรด
  pkg_format_id: z.number().int().optional().nullable(),
  pkg_staff_tier: z.enum(['CG', 'NA', 'PN', 'RN']).optional().nullable(),
  // ขอพนักงานที่สื่อสารภาษาอังกฤษได้ — ค่าภาษาถูกบวกเข้า fee ที่หน้าเว็บแล้ว ธงนี้บอกว่า fee รวมค่าภาษาไว้
  pkg_english: z.boolean().optional(),

  // [physio] แพ็คเกจกายภาพบำบัดที่ซื้อ — ระบบเติมค่าจ้างจากราคาพิเศษให้
  physio_package_id: z.number().int().optional().nullable(),
  /* จำนวนแพ็กที่ซื้อ (17 พ.ย. 2569) — รายเดือน × 2 = สองเดือน · แพ็กกายภาพ × 2 = จำนวนครั้งสองเท่า
     ว่าง = 1 · ราคา/ค่าจ้างที่หน้าเว็บส่งมาคูณจำนวนแล้ว · server คูณเองเมื่อดึงค่าจ้าง/ราคาเต็มจากแพ็ก */
  pkg_quantity: z
    .number()
    .int('จำนวนแพ็กต้องเป็นจำนวนเต็ม')
    .min(1, 'จำนวนแพ็กต้องอย่างน้อย 1')
    // ไม่จำกัดจำนวนแพ็ก (ผู้ใช้ขอ 30 พ.ย. 2569) — เพดาน 9999 แค่กันพิมพ์ผิด/ตัวเลขล้น (MAX_PKG_QUANTITY ใน addonLink.js)
    .max(9999, 'จำนวนแพ็กมากเกินไป')
    .optional()
    .nullable(),

  /* เคสที่เข้าระบบกลางทาง (19 พ.ย. 2569) — ยอดยกมาจากก่อนมีในระบบ · ไม่ติ๊ก joined_midway = repo ล้างเป็น 0 ทั้งหมด
     เพดาน (ไม่เกินแพ็ก/ราคา/ค่าจ้าง) ตรวจที่ repo เพราะต้องรู้แพ็กที่เลือก */
  joined_midway: z.boolean().optional(),
  carried_used: z.number().int('จำนวนที่ใช้ไปแล้วต้องเป็นจำนวนเต็ม').min(0, 'ต้องไม่ติดลบ').max(9999).optional().nullable(),
  carried_paid: z.number().min(0, 'ยอดที่ชำระแล้วต้องไม่ติดลบ').optional().nullable(),
  carried_staff_paid: z.number().min(0, 'ค่าจ้างที่จ่ายแล้วต้องไม่ติดลบ').optional().nullable(),

  // ---------- รายละเอียดผู้รับบริการ ----------
  // ว่างได้เมื่อระบุผู้ว่าจ้าง (เช็คใน createCaseSchema ด้านล่าง) — repo เติม PATIENT_PENDING ให้
  client_name: z.string().trim().max(200).optional().nullable(),
  patient_gender: z.enum(['male', 'female', 'other']).optional().nullable(),
  patient_age: z
    .number()
    .int('อายุต้องเป็นจำนวนเต็ม')
    .min(0, 'อายุต้องไม่ติดลบ')
    .max(130, 'อายุไม่ถูกต้อง')
    .optional()
    .nullable(),
  weight_kg: z.number().positive('น้ำหนักต้องมากกว่า 0').max(500).optional().nullable(),
  height_cm: z.number().positive('ส่วนสูงต้องมากกว่า 0').max(300).optional().nullable(),
  medical_history: optionalLongText,
  current_symptoms: optionalLongText,
  medical_devices: optionalLongText,
  care_goal: optionalLongText,

  // ---------- รายละเอียดการใช้บริการ ----------
  service_start_preference: optionalText,
  address: optionalText,
  /* ต้องมีตัวเลขพอโทรออกได้จริง — กฎเดียวกับ optionalPhone ใน customers/patients
     "ตรวจรอบ 18" แก้ให้สองที่นั้นแล้วแต่ลืมช่องนี้ (Gemini ชี้ 8 พ.ย. 2569 · ยืนยันแล้ว)
     กฎเดิมดูแค่ "อักขระที่อนุญาต 8–20 ตัว" — "++++++++" หรือเว้นวรรคแปดตัวจึงผ่านเข้าฐาน
     เป็นเบอร์ของเคส แล้วคนที่รับงานเห็นช่องเบอร์มีค่า แต่โทรหาบ้านลูกค้าไม่ได้ */
  client_phone: z
    .string()
    .regex(/^[0-9+\-\s]{8,20}$/, 'เบอร์โทรไม่ถูกต้อง')
    .refine((v) => (v.match(/\d/g) ?? []).length >= 8, 'เบอร์โทรต้องมีตัวเลขอย่างน้อย 8 หลัก')
    .optional()
    .nullable(),
  nurse_call_preference: optionalText,

  start_date: date.optional().nullable(),
  end_date: date.optional().nullable(),
  fee: z.number().nonnegative('ค่าจ้างต้องไม่ติดลบ').optional().nullable(),
  // ต้นทุนพนักงานของเคส — รับจาก manager ได้; null = กลับไปใช้ค่าจากบริการที่เลือก
  // สิทธิ์ manager-only บังคับที่ route เพราะ schema ไม่รู้ว่าใครเป็นผู้เรียก
  staff_pay: z.number().nonnegative('ค่าจ้างพนักงานต้องไม่ติดลบ').optional().nullable(),

  // อุปกรณ์เสริม + หัตถการที่คิดเงินเพิ่มจากค่าบริการ — ถูกบวกเข้ายอดใบแจ้งหนี้ (ดู lib/addons.js)
  // null/ไม่ส่ง = ไม่มีรายการ · ส่ง [] ตอนแก้เคส = ล้างรายการเดิมทิ้ง
  // หัตถการ = kind 'procedure' (จำนวน 1 เสมอ) · vn ที่ส่งมาใช้ได้เฉพาะเลขเดิมของเคสนี้ (ดู visitNumbers.js)
  addons: z
    .array(
      z.object({
        name: z.string().trim().min(1, 'กรุณากรอกชื่อรายการ').max(200),
        quantity: z.number().positive('จำนวนต้องมากกว่า 0').max(10000).default(1),
        unit_price: z.number().nonnegative('ราคาต้องไม่ติดลบ').max(10_000_000),
        // equipment/rent = เช่า (ไม่ติดคีย์) · sale = ซื้อขาด (ชื่อสินค้าจริงบนใบลูกค้า) · procedure = หัตถการ
        kind: z.enum(['equipment', 'procedure', 'rent', 'sale']).optional(),
        vn: z.string().trim().max(20).optional().nullable(),
      }),
    )
    .max(50, 'อุปกรณ์เสริมและหัตถการรวมกันได้ไม่เกิน 50 รายการ')
    .optional()
    .nullable(),

  // พิกัดสถานที่ดูแล (สำหรับ geofence ตอนเช็คอิน) — ตั้งจาก geocode ที่อยู่ หรือกรอกมือ
  geo_lat: z.number().min(-90).max(90).optional().nullable(),
  geo_lng: z.number().min(-180).max(180).optional().nullable(),
  geofence_radius_m: z.number().int().positive().max(5000).optional().nullable(),

  note: optionalText,

  // จับคู่พนักงานตั้งแต่ตอนสร้างเคยได้ ถ้าเว้นว่างจะเป็น 'ยังไม่จับคู่พนักงาน'
  assigned_to: z.string().trim().optional().nullable(),

  // ต่อเคส: รหัสเคสรอบก่อน — ตั้งได้ตอนสร้างเท่านั้น (updateCaseSchema ตัดออก)
  renewed_from: z.string().trim().min(1).optional().nullable(),
  // ต่อเคส Homecare: แพ็กกายภาพของรอบก่อนที่ติ๊กให้ย้ายตามมา (ไม่ส่ง = ทุกแพ็กที่ย้ายได้ · ดู create() ใน repo.js)
  carry_addons: z.array(z.string().trim().min(1)).max(50).optional(),

  // แพ็กกายภาพเสริม: รหัสเคส Homecare ที่ซื้อแพ็กนี้เพิ่ม — ตั้งได้ตอนสร้างเท่านั้น (updateCaseSchema ตัดออก)
  addon_of: z.string().trim().min(1).optional().nullable(),
  // แพ็กเสริม: เก็บเงินรวมในใบแจ้งหนี้ของเคส Homecare (ไม่ออกใบของตัวเอง) — ตั้งได้ตอนสร้างเท่านั้น
  bill_with_parent: z.boolean().optional(),

  /* ทีมดูแลเคส (คนที่ 2 ขึ้นไป) ที่เลือกไว้ตอนสร้าง — ตั้งได้ตอนสร้างเท่านั้น
     ไม่ส่ง = ต่อเคสแล้วทีมรอบก่อนตามมาทั้งหมดเหมือนเดิม · ส่งมา (รวม []) = เอาเฉพาะคนที่ระบุ
     หน้าต่อเคสให้ติ๊กเลือกว่าใครตามมา คนที่ไม่ติ๊กต้องไม่ถูกใส่กลับเข้าทีมเงียบๆ */
  team: z.array(z.string().trim().min(1)).max(20, 'ทีมดูแลเคสได้ไม่เกิน 20 คน').optional(),
});

// สถานะเปลี่ยนผ่าน endpoint เฉพาะ (assign/unassign/close/reopen) เท่านั้น ไม่ให้แก้ตรงๆ
// เพื่อไม่ให้เกิดกรณี 'จับคู่แล้ว' แต่ไม่มีพนักงาน
/* วันสิ้นสุดต้องไม่มาก่อนวันเริ่ม — ของเดิมตรวจแค่ว่าแต่ละช่องเป็นวันที่มีจริงในปฏิทิน
   สลับวันแล้วเคสจะถูกจัดเข้า "รอยืนยันปิดเคส" หรือ "กำลังให้บริการ" ผิดช่วงโดยไม่มี error
   (Codex ข้อ 2 · 8 พ.ย. 2569) · ฝั่งแก้ไข (PATCH) ตรวจได้เฉพาะตอนส่งมาทั้งคู่
   ส่งมาช่องเดียวต้องเทียบกับค่าในฐาน ซึ่งทำที่ชั้น route (ดู cases/routes.js) */
const checkDateOrder = (v, ctx) => {
  if (v.start_date && v.end_date && v.end_date < v.start_date) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['end_date'],
      message: 'วันสิ้นสุดต้องไม่มาก่อนวันเริ่ม',
    });
  }
};

export const createCaseSchema = caseFields.superRefine((v, ctx) => {
  if (!v.client_name && !v.customer_id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['client_name'],
      message: 'กรุณากรอกชื่อผู้รับบริการ หรือระบุผู้ว่าจ้าง',
    });
  }
  if (v.start_date && v.end_date && v.end_date < v.start_date) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['end_date'], message: END_BEFORE_START });
  }
});

/* วันสิ้นสุดก่อนวันเริ่ม = ลงกะอัตโนมัติไม่ได้สักวัน และเคสขึ้น "เลยกำหนดปิด" ทันทีที่ถึงวันเริ่ม
   ฝั่งแก้เคสตรวจใน repo.update (ต้องรวมกับค่าเดิม เพราะแก้มาช่องเดียวได้) */
export const END_BEFORE_START = 'วันสิ้นสุดต้องไม่ก่อนวันเริ่ม';

export const updateCaseSchema = caseFields
  .omit({ assigned_to: true, renewed_from: true, addon_of: true, bill_with_parent: true, team: true, carry_addons: true })
  .partial()
  .extend({
    // รหัสของแฟ้มผู้รับบริการที่จะสร้างให้ ตอนเพิ่งใส่ชื่อผู้รับบริการให้เคสที่เปิดด้วยผู้ว่าจ้างอย่างเดียว
    // (ไม่ใช่คอลัมน์ของเคส — ดู patientForNamedCase ใน cases/repo.js)
    patient_code: patientCode.optional().nullable(),
  })
  .superRefine(checkDateOrder);

export const assignSchema = z.object({
  employee_id: z.string().trim().min(1, 'กรุณาเลือกพนักงาน'),
  // ยืนยันมอบหมายทั้งที่เคสยังขาดที่อยู่/เบอร์ (ดูด่านใน routes.js · Codex ข้อ 1 · 8 พ.ย. 2569)
  force: z.boolean().optional(),
});

/**
 * ปล่อยค่าจ้างของเคสหนึ่งก้อน — ค่าจ้างพนักงานเป็นยอดเหมาของทั้งเคส ไม่ใช่ยอดต่อครั้ง
 *
 * amount ไม่ส่งมา = ยอดคงเหลือของเคส (ยอดเหมา − ที่ปล่อยไปแล้ว) ซึ่งเป็นกรณีปกติ
 * ส่งมาเอง = จ่ายบางส่วน หรือจ่ายไม่เต็มเพราะปิดเคสก่อนกำหนด — ผู้จัดการเป็นคนตัดสิน
 * ไม่ให้ระบบเกลี่ยตามสัดส่วนงานที่ทำเอง เพราะยอดที่ตกลงกับพนักงานเป็นเรื่องที่คุยกันเป็นรายกรณี
 *
 * ปล่อย 0 บาทไม่มีความหมาย มีแต่จะทำให้รายการค่าจ้างรก (เกณฑ์เดียวกับการรับชำระในใบแจ้งหนี้)
 */
export const releasePaySchema = z.object({
  request_id: z.string().uuid('รหัสป้องกันการปล่อยค่าจ้างซ้ำไม่ถูกต้อง'),
  amount: z.number().positive('ยอดที่ปล่อยต้องมากกว่า 0').optional().nullable(),
  note: optionalText,

  /* วันที่นัดจ่ายงวดนี้ — ไม่บังคับ (ปล่อยไว้ว่างแปลว่ายังไม่ได้นัด) แต่ถ้าใส่มาต้องเป็นวันที่จริง
     ไม่ห้ามวันในอดีต เพราะการบันทึกย้อนหลังว่า "งวดนี้นัดไว้เมื่อวาน" เป็นเรื่องปกติ */
  due_date: date.optional().nullable(),

  /* เคสที่มีพนักงานหลายคน: ใครได้เท่าไหร่ในงวดนี้
     ไม่ส่งมา = ให้ระบบเกลี่ยตามกะที่ทำจริง (พร้อมไล่ชดเชยงวดก่อน ดู allocateShares)
     ส่งมา = ผู้จัดการตัดสินเอง ซึ่งเป็นเรื่องปกติเพราะยอดที่ตกลงกับแต่ละคนไม่ได้มาจากจำนวนกะเสมอไป

     0 บาทเป็นค่าที่ยอมรับตรงนี้ (ต่างจาก amount ของทั้งงวด) เพราะมันแปลว่า "คนนี้ไม่รับงวดนี้"
     ซึ่งต้องส่งมาได้ ไม่งั้นการเอาใครออกจากงวดจะทำได้ทางเดียวคือตัดชื่อออกจากรายการ
     แล้วผลรวมก็จะไม่ตรงกับยอดของงวดโดยไม่มีใครตั้งใจ (แถว 0 ไม่ถูกบันทึกเป็นก้อนเงิน) */
  shares: z
    .array(
      z.object({
        employee_id: z.string().trim().min(1),
        amount: z.number().min(0, 'ส่วนแบ่งติดลบไม่ได้'),
      }),
    )
    .min(1)
    .optional(),
});

/**
 * ข้อตกลงส่วนแบ่งค่าจ้างของเคส — "เคสนี้ ใครได้เท่าไหร่" ตั้งครั้งเดียว ใช้กับทุกงวด
 *
 * ส่งรายการว่างมา = ล้างข้อตกลง กลับไปหารเท่ากันทุกคนตามปกติ (สองคนคนละครึ่ง สามคนหารสาม)
 * ต้องส่งได้ ไม่งั้นการ "เลิกตกลงพิเศษ" จะทำไม่ได้เลยนอกจากไปตั้งเลขที่หารเท่ากันเองทีละคน
 *
 * 0 บาทเป็นค่าที่ยอมรับ = ตกลงว่าคนนี้ไม่รับค่าจ้างของเคสนี้ (ต่างจากไม่มีชื่อในรายการ
 * ซึ่งแปลว่ายังไม่ได้ตั้ง แล้วผลรวมก็จะไม่ตรงกับค่าจ้างของเคส)
 */
export const payShareAgreementSchema = z.object({
  shares: z.array(
    z.object({
      employee_id: z.string().trim().min(1),
      share: z.number().min(0, 'ส่วนแบ่งติดลบไม่ได้'),
    }),
  ),
});

// ยกเลิกเคส — เหตุผลไม่บังคับ แต่เก็บไว้ให้ไล่ประวัติได้ว่าทำไมถึงยกเลิก
// reason_id = หมวดเหตุผล (categories โดเมน cancel_case · 16 พ.ย. 2569) · reason = รายละเอียดที่พิมพ์เพิ่ม
export const cancelSchema = z.object({
  reason: z.string().trim().max(500).optional().nullable(),
  reason_id: z.number().int().positive().optional().nullable(),
  // ยกเลิกนัดทั้งหมด: false = แจ้งเฉพาะพนักงาน (15 ธ.ค. 2569) · เส้นยกเลิกเคสไม่อ่านค่านี้
  notify_family: z.boolean().optional(),
});

/**
 * ปิดเคส — end_date ลงเป็นวันสิ้นสุดบริการ · force = ยืนยันแล้วว่ารู้ว่ายังมีกะค้าง
 *
 * เดิมอ่านสองค่านี้จาก req.body ตรงๆ โดยไม่ผ่านตัวตรวจ (เส้นอื่นผ่านหมด) วันที่ผิดรูปจึงวิ่งไปตาย
 * ที่ฐานข้อมูลด้วยรหัส 22007 ซึ่งไม่มีในตารางแปลข้อความ กลายเป็น 500 "เกิดข้อผิดพลาดภายในระบบ"
 * ทั้งที่เป็นแค่ค่าที่กรอกผิด — ตรวจตรงนี้แล้วได้ 400 ที่บอกได้ว่าผิดช่องไหน
 */
export const closeCaseSchema = z.object({
  end_date: date.optional().nullable(),
  force: z.boolean().optional(),
});

// ช่วงเวลาที่เปิดเคส — ปีและเดือนแยกกัน (เดือนใช้ได้ต่อเมื่อระบุปีด้วย)
export const periodSchema = z.object({
  year: z.string().regex(/^\d{4}$/, 'ปีต้องเป็นตัวเลข 4 หลัก (ค.ศ.)').optional(),
  month: z.string().regex(/^(0[1-9]|1[0-2])$/, 'เดือนต้องเป็น 01–12').optional(),
});

// ---------- วันนัดให้บริการ = "กะงาน" (case_visits) ----------
export const VISIT_STATUSES = ['scheduled', 'done', 'cancelled'];

// เวลานัด 'HH:MM' แบบ 24 ชม. — ว่างได้ (บางเคสไม่กำหนดเวลาตายตัว)
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'เวลาต้องอยู่ในรูปแบบ HH:MM (24 ชม.)');

export const createVisitSchema = z.object({
  visit_date: date,
  // พนักงานที่นัดให้ไปกะนี้ — เว้นว่าง = ใช้ผู้รับผิดชอบหลักของเคส (repo เติมให้)
  assigned_to: z.string().trim().min(1).optional().nullable(),
  planned_start: time.optional().nullable(),
  planned_end: time.optional().nullable(),
  note: optionalText,
});

// จำนวนกะสูงสุดต่อการสร้างหนึ่งครั้ง — ตารางจริงของเคสหนึ่งเดือนอยู่ราว 30 กะ
// เผื่อไว้ถึง 200 สำหรับเคสยาวข้ามไตรมาส แต่ไม่ปล่อยไม่จำกัด กันกรอกปีผิดแล้วได้กะเป็นพัน
export const MAX_BULK_VISITS = 200;

/** ทุกวันในช่วง (รวมวันเริ่ม–วันจบ) ที่ตรงกับวันในสัปดาห์ที่เลือก — คิดบน UTC ให้วันไม่เลื่อนตามโซนเครื่อง */
function datesInRange(from, to, weekdays) {
  const out = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += 86_400_000) {
    const d = new Date(t);
    if (weekdays?.length && !weekdays.includes(d.getUTCDay())) continue;
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/**
 * ลงนัดตามจำนวนครั้ง — เริ่มวัน from แล้วไล่ไปตามวันในสัปดาห์ที่เลือกจนครบ count (ปุ่ม "ลงนัดทั้งแพ็ก" · ดร. 26 ต.ค. 2569)
 * ไม่เลือกวันในสัปดาห์ = ทุกวัน · กันวนไม่จบด้วยเพดาน 3 ปี
 */
export function datesByCount(from, weekdays, count) {
  const out = [];
  const start = Date.parse(`${from}T00:00:00Z`);
  for (let i = 0; out.length < count && i < 1100; i++) {
    const d = new Date(start + i * 86_400_000);
    if (weekdays?.length && !weekdays.includes(d.getUTCDay())) continue;
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/**
 * ลงกะหลายวันในครั้งเดียว — รับได้สองแบบ:
 *   dates: ['2026-08-10', ...]           = วันที่เลือกไว้บนปฏิทิน (หน้าเว็บใช้แบบนี้)
 *   from/to (+weekdays)                  = ทั้งช่วง เช่น จันทร์–ศุกร์ ทั้งเดือน
 * weekdays = วันในสัปดาห์ที่ให้ลง (0=อาทิตย์ … 6=เสาร์) · เว้นว่าง = ทุกวันในช่วง
 */
export const bulkVisitSchema = z
  .object({
    dates: z.array(date).optional(),
    from: date.optional(),
    to: date.optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    // ลงตามจำนวนครั้ง (ใช้กับ from + weekdays แทน to) — ปุ่ม "ลงนัดทั้งแพ็ก"
    count: z.number().int().positive().max(MAX_BULK_VISITS).optional(),
    assigned_to: z.string().trim().min(1).optional().nullable(),
    // ลงนัดแล้วส่งให้พาร์ทเนอร์เลย (partners/ · 21 พ.ย. 2569) — ไม่มีคน รอหัวหน้าบริษัทเลือก · ใช้คู่กับ assigned_to ไม่ได้
    partner_id: z.coerce.number().int().positive().optional().nullable(),
    planned_start: time.optional().nullable(),
    planned_end: time.optional().nullable(),
    note: optionalText,
  })
  .superRefine((v, ctx) => {
    if (v.partner_id && v.assigned_to) {
      ctx.addIssue({ code: 'custom', path: ['partner_id'], message: 'เลือกได้อย่างเดียว — ลงให้พนักงาน หรือส่งให้พาร์ทเนอร์' });
      return;
    }
    const listed = v.dates?.length ?? 0;
    /* ลงตามจำนวนครั้ง (from + count ไม่มี to) — เพดานถูกบังคับที่ตัว count แล้ว (max MAX_BULK_VISITS)
       🔴 ต้องมี !v.to ด้วย: ของเดิมส่ง from+to+count มาพร้อมกันแล้วหลุดด่านทั้งก้อน
       ทั้งการตรวจ to < from และเพดานจำนวนกะ — ขณะที่ transform เลือกใช้ datesInRange(from, to)
       เพราะมี to อยู่ ยิง from 2026-01-01 to 2030-12-31 count 1 จึงลงกะได้พันกว่าใบในครั้งเดียว
       (Gemini ชี้ 8 พ.ย. 2569 · ยืนยันกับโค้ดแล้ว — ต้องกันที่ server ไม่ใช่พึ่งหน้าจอ) */
    if (listed === 0 && v.from && v.count && !v.to) return;
    if (listed === 0 && !(v.from && v.to)) {
      ctx.addIssue({ code: 'custom', path: ['dates'], message: 'กรุณาเลือกวันที่จะลงกะ' });
      return;
    }

    if (listed === 0) {
      if (v.to < v.from) {
        ctx.addIssue({ code: 'custom', path: ['to'], message: 'วันสิ้นสุดต้องไม่มาก่อนวันเริ่ม' });
        return;
      }
      if (datesInRange(v.from, v.to, v.weekdays).length === 0) {
        ctx.addIssue({ code: 'custom', path: ['weekdays'], message: 'ช่วงที่เลือกไม่มีวันไหนตรงกับวันในสัปดาห์ที่ระบุ' });
      }
    }

    const n = listed || datesInRange(v.from, v.to, v.weekdays).length;
    if (n > MAX_BULK_VISITS) {
      ctx.addIssue({
        code: 'custom',
        path: listed ? ['dates'] : ['to'],
        message: `ครั้งนี้จะได้ ${n} กะ ซึ่งเกิน ${MAX_BULK_VISITS} กะต่อครั้ง — แบ่งเป็นช่วงย่อยก่อน`,
      });
    }
  })
  // ส่งวันซ้ำมาก็ลงครั้งเดียว และเรียงให้เสมอ ผลลัพธ์จะได้ไม่ขึ้นกับลำดับที่ผู้ใช้แตะปฏิทิน
  .transform((v) => ({
    ...v,
    dates: v.dates?.length
      ? [...new Set(v.dates)].sort()
      : v.count && !v.to
        ? datesByCount(v.from, v.weekdays, v.count)
        : datesInRange(v.from, v.to, v.weekdays),
  }));

/**
 * ตรวจก่อนบันทึกว่าวันที่เลือกไว้จะชนกับงานอื่นของคนคนนั้นไหม
 * แยกจาก bulk เพราะหน้าเว็บเรียกทุกครั้งที่ผู้ใช้เปลี่ยนวัน/คน/เวลา ซึ่งยังไม่ใช่การบันทึก
 */
export const previewVisitsSchema = z.object({
  dates: z.array(date).min(1, 'กรุณาเลือกวันที่จะลงกะ').max(MAX_BULK_VISITS),
  assigned_to: z.string().trim().min(1).optional().nullable(),
  planned_start: time.optional().nullable(),
  planned_end: time.optional().nullable(),
});

/**
 * ลบกะหลายวัน — ระบุเป็นช่วง (from/to) หรือรายวัน (dates) ก็ได้
 * กะที่เช็คอินไปแล้วระบบจะข้ามให้เองทั้งสองแบบ (ดู removeVisitsOn)
 */
export const visitRangeSchema = z
  .object({
    dates: z.array(date).optional(),
    from: date.optional(),
    to: date.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.dates?.length) return;
    if (!v.from || !v.to) {
      ctx.addIssue({ code: 'custom', path: ['dates'], message: 'ต้องระบุวันที่จะลบ (dates หรือ from/to)' });
      return;
    }
    if (v.to < v.from) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'วันสิ้นสุดต้องไม่มาก่อนวันเริ่ม' });
    }
  })
  .transform((v) => ({
    ...v,
    dates: v.dates?.length ? [...new Set(v.dates)].sort() : datesInRange(v.from, v.to),
  }));

// แก้ได้ทั้งเลื่อนวัน เปลี่ยนคนที่ไป เวลานัด สถานะ (ไปมาแล้ว/ไม่ได้ไป) และหมายเหตุ
// ไม่มีค่าจ้างรายกะแล้ว — ค่าจ้างเป็นก้อนเดียวต่อเคส กดปล่อยที่หน้าเคส (ดู releasePaySchema)
export const updateVisitSchema = z
  .object({
    visit_date: date,
    assigned_to: z.string().trim().min(1).nullable(),
    planned_start: time.nullable(),
    planned_end: time.nullable(),
    status: z.enum(VISIT_STATUSES, { errorMap: () => ({ message: 'สถานะวันนัดไม่ถูกต้อง' }) }),
    note: optionalText,
    /* เหตุผลที่ยกเลิก (ใช้คู่กับ status = cancelled) — ต่อท้ายหมายเหตุของกะ และส่งไปกับข้อความแจ้งยกเลิกทาง LINE */
    cancel_reason: z.string().trim().max(300, 'หมายเหตุยาวเกิน 300 ตัวอักษร').optional().nullable(),
    // หมวดเหตุผล (categories โดเมน cancel_visit · 16 พ.ย. 2569) — ชื่อเหตุผลถูกเขียนนำหน้า cancel_reason ให้ที่ route
    cancel_reason_id: z.number().int().positive().optional().nullable(),
    // false = ยกเลิกแล้วแจ้งเฉพาะพนักงาน ไม่ส่งถึงญาติ (15 ธ.ค. 2569) · ไม่ใช่ช่องของกะ ไม่ถูกบันทึก
    notify_family: z.boolean(),
  })
  .partial();

/**
 * ย้ายกะจากปฏิทิน (ลากวาง / ปุ่มย้ายวันบนมือถือ) — คนไปคงเดิมเสมอ
 * ไม่ส่ง planned_start = เวลาคงเดิม ย้ายแค่วัน · ส่งมา = ลงช่องเวลาใหม่ (planned_end ส่งมาด้วยเมื่อกะมีเวลาจบ)
 */
export const moveVisitSchema = z.object({
  visit_date: date,
  planned_start: time.optional(),
  planned_end: time.nullable().optional(),
});

// ---------- รายงานอาการผู้รับบริการ (case_reports) ----------

/**
 * ช่วงค่าของสัญญาณชีพต้องตรงกับ CHECK ในตาราง — กรอกเกินช่วงต้องได้ 400 ที่บอกว่าช่องไหนผิด
 * ไม่ใช่หลุดไปตายที่ฐานข้อมูลด้วยรหัส 23514 ซึ่งกลายเป็นข้อความที่อ่านแล้วไม่รู้ว่าต้องแก้ตรงไหน
 *
 * ช่วงกว้างกว่าค่าปกติของคนโดยตั้งใจ: หน้าที่ของมันคือกันพิมพ์ผิดคนละหลัก (ชีพจร 780)
 * ไม่ใช่ตัดสินว่าค่าไหนผิดปกติ — ค่าที่วิกฤตแต่เป็นของจริงต้องบันทึกได้เสมอ เพราะเป็นค่าที่ต้องรีบบันทึกที่สุด
 */
const vital = (min, max, label, unit, { integer = true } = {}) => {
  const range = `${label}ต้องอยู่ระหว่าง ${min}–${max} ${unit}`;
  const n = z.number({ invalid_type_error: `${label}ต้องเป็นตัวเลข` });
  return (integer ? n.int(`${label}ต้องเป็นจำนวนเต็ม`) : n)
    .min(min, range)
    .max(max, range)
    .optional()
    .nullable();
};

/** ช่องอาการ/การดูแล — ยาวเท่าช่องอาการของเคส เพราะเป็นบันทึกเชิงบรรยายของคนที่อยู่หน้างาน */
const reportText = z.string().trim().max(2000).optional().nullable();

/** ตัวเลือกตายตัว — ค่าต้องตรงกับ CHECK ในตาราง ไม่งั้นจะไปตายที่ฐานข้อมูลแทนที่จะได้ 400 ที่บอกช่อง */
const choice = (values, label) =>
  z.enum(values, { errorMap: () => ({ message: `${label}ไม่ถูกต้อง` }) }).optional().nullable();

/** ทำแล้ว/ไม่ได้ทำ — ว่าง (null) = ไม่ได้ระบุ หรือไม่เกี่ยวกับเคสนี้ */
const flag = z.boolean().optional().nullable();

/** ปริมาณ/จำนวน — เริ่มที่ 0 เสมอ (ติดลบไม่มีความหมาย) เพดานตรงกับ CHECK ในตาราง */
const amount = (max, label, unit, opts) => vital(0, max, label, unit, opts);

const DEVICE = ['ok', 'problem', 'na'];
const DONE = ['done', 'not_done', 'na'];

const reportFields = z.object({
  // ---------- 1. ข้อมูลการปฏิบัติงาน ----------
  // กะ/นัดที่รายงานใบนี้เป็นของมัน — เว้นว่างได้ (เช่น พยาบาลโทรติดตามอาการ ไม่ได้เกิดจากการไปเยี่ยม)
  // ตัวเลขต้องอยู่ในเคสเดียวกันด้วย ซึ่ง zod ตรวจให้ไม่ได้ (ต้องถามฐานข้อมูล) — ดู ensureVisitInCase ที่ชั้น route
  visit_id: z.number().int().positive().optional().nullable(),

  /* เว้นว่างได้ = วันนี้ (เวลาไทย ฝั่ง server) — พนักงานหน้างานกดบันทึกได้เลยโดยไม่ต้องแตะช่องวันที่
     ห้ามเป็นอนาคต (ตรวจรอบ 16 — เดิมแก้ใบเก่าให้ลงวันที่ 2099 ได้ ได้ 200)
     รายงานการดูแลคือบันทึกสิ่งที่เกิดไปแล้ว · ญาติเห็นรายงานเรียงตามวันที่
     ใบที่ลงวันอนาคตจึงค้างอยู่หัวรายการของครอบครัวไปตลอด ทับใบจริงของวันนี้
     (ปัญหาเดียวกับวันที่รับชำระใบแจ้งหนี้ รอบ 13 และวันที่จ่ายค่าจ้าง รอบ 14) */
  report_date: pastDate.optional().nullable(),
  report_time: time.optional().nullable(),
  shift: choice(['day', 'night', 'other'], 'เวร'),
  report_type: choice(['routine', 'change', 'incident'], 'ประเภทรายงาน'),

  // ---------- 2. สภาพทั่วไป ----------
  condition_change: choice(['same', 'better', 'worse', 'new_issue'], 'สภาพเทียบครั้งก่อน'),
  consciousness: choice(['alert', 'drowsy', 'confused', 'restless', 'unresponsive', 'other'], 'ระดับความรู้สึกตัว'),
  mood: choice(['normal', 'anxious', 'aggressive', 'uncooperative', 'other'], 'อารมณ์/พฤติกรรม'),
  breathing: choice(['normal', 'dyspnea', 'cough', 'sputum_up', 'other'], 'การหายใจ'),
  sleep: choice(['good', 'interrupted', 'insomnia', 'hypersomnia'], 'การนอน'),
  pain_score: vital(0, 10, 'ระดับความเจ็บปวด', '(0–10)'),
  pain_location: optionalText,

  // ---------- 3. สัญญาณชีพ ----------
  bp_systolic: vital(40, 300, 'ความดันตัวบน', 'mmHg'),
  bp_diastolic: vital(20, 200, 'ความดันตัวล่าง', 'mmHg'),
  pulse: vital(20, 250, 'ชีพจร', 'ครั้ง/นาที'),
  respiratory_rate: vital(4, 80, 'อัตราการหายใจ', 'ครั้ง/นาที'),
  temperature_c: vital(30, 45, 'อุณหภูมิ', '°C', { integer: false }),
  spo2: vital(50, 100, 'ออกซิเจนปลายนิ้ว', '%'),
  blood_sugar: vital(10, 800, 'น้ำตาลปลายนิ้ว', 'mg/dL', { integer: false }),
  weight_kg: vital(1, 500, 'น้ำหนัก', 'กก.', { integer: false }),

  // ---------- 4. ระบบหายใจ / Tracheostomy / Oxygen ----------
  oxygen_use: choice(['none', 'in_use'], 'การใช้ออกซิเจน'),
  oxygen_lpm: amount(60, 'อัตราออกซิเจน', 'L/min', { integer: false }),
  sputum_amount: choice(['none', 'small', 'moderate', 'large'], 'ปริมาณเสมหะ'),
  sputum_color: choice(['clear', 'white', 'yellow', 'green', 'blood', 'other'], 'สีเสมหะ'),
  sputum_character: choice(['thin', 'thick', 'sticky'], 'ลักษณะเสมหะ'),
  suction_status: choice(['done', 'not_needed', 'problem'], 'การดูดเสมหะ'),
  suction_count: amount(99, 'จำนวนครั้งที่ดูดเสมหะ', 'ครั้ง'),
  trach_status: choice(['normal', 'problem'], 'Tracheostomy'),
  inner_tube_care: choice(DONE, 'Inner tube care'),
  cuff_care: choice(['done', 'problem', 'na'], 'Balloon/Cuff care'),
  neck_wound: choice(['normal', 'red', 'swollen', 'discharge', 'other'], 'แผลรอบคอ'),

  // ---------- 5. อาหารและน้ำ ----------
  feed_route: choice(['oral', 'ng', 'peg'], 'ทางที่ให้อาหาร'),
  feed_formula: optionalText,
  feed_volume_ml: amount(5000, 'ปริมาณอาหาร', 'ml', { integer: false }),
  feed_rate_ml_hr: amount(1000, 'อัตราการให้อาหาร', 'ml/hr', { integer: false }),
  water_flush_ml: amount(5000, 'น้ำตาม/Flush', 'ml', { integer: false }),
  feed_tolerance: choice(['normal', 'fullness', 'nausea', 'vomiting', 'bloating', 'other'], 'การรับอาหาร'),
  gastric_output_ml: amount(5000, 'Gastric content', 'ml', { integer: false }),

  // ---------- 6. การขับถ่าย ----------
  urine_ml: amount(10000, 'ปัสสาวะ', 'ml', { integer: false }),
  urine_color: choice(['normal', 'dark', 'cloudy', 'blood', 'other'], 'สีปัสสาวะ'),
  urine_odor: flag,
  foley_status: choice(['normal', 'problem', 'na'], 'สายสวนปัสสาวะ'),
  stool_count: amount(30, 'จำนวนครั้งที่ถ่าย', 'ครั้ง'),
  stool_amount: choice(['small', 'moderate', 'large'], 'ปริมาณอุจจาระ'),
  stool_grams: amount(5000, 'น้ำหนักอุจจาระ', 'g', { integer: false }),
  stool_scale: vital(1, 7, 'ลักษณะอุจจาระ (Bristol)', '(1–7)'),
  diaper_changes: amount(30, 'จำนวนครั้งที่เปลี่ยนผ้าอ้อม', 'ครั้ง'),
  gas_vent_ml: amount(5000, 'Gas/Venting', 'ml', { integer: false }),
  other_output_ml: amount(5000, 'Output อื่นๆ', 'ml', { integer: false }),

  // ---------- 7. ADL ----------
  adl_bath: flag,
  adl_oral_care: flag,
  adl_hair_wash: flag,
  adl_skin_care: flag,
  adl_clothes: flag,
  adl_eye_care: flag,
  adl_transfer: flag,
  adl_ambulation: flag,
  positioning_count: amount(48, 'จำนวนครั้งที่เปลี่ยนท่า', 'ครั้ง'),

  // ---------- 8. ฟื้นฟู / กิจกรรม ----------
  rehab_rom: choice(DONE, 'ROM / Exercise'),
  rehab_program: choice(DONE, 'กายภาพตามโปรแกรม'),
  rehab_minutes: amount(600, 'ระยะเวลาทำกิจกรรม', 'นาที'),
  rehab_cooperation: choice(['good', 'fair', 'poor'], 'ความร่วมมือ'),
  rehab_after: choice(['normal', 'tired', 'pain', 'abnormal'], 'อาการหลังทำกิจกรรม'),

  // ---------- 9. ผิวหนัง / แผล ----------
  skin_status: choice(['normal', 'abnormal'], 'สภาพผิวหนัง'),
  skin_redness: flag,
  pressure_sore: flag,
  wound_progress: choice(['better', 'same', 'worse', 'na'], 'แผลเดิม'),
  wound_location: optionalText,
  dressing_done: flag,
  // รูปแผลส่งมาเป็น data URL (เบราว์เซอร์ย่อแล้ว) — ส่ง null = ลบรูปเดิมทิ้ง
  wound_photo: imageSchema.optional().nullable(),

  // ---------- 10. สายและอุปกรณ์ ----------
  dev_ng: choice(DEVICE, 'สาย NG'),
  dev_peg: choice(DEVICE, 'PEG'),
  dev_trach: choice(DEVICE, 'Tracheostomy'),
  dev_foley: choice(DEVICE, 'สายสวนปัสสาวะ'),
  dev_oxygen: choice(DEVICE, 'เครื่องออกซิเจน'),
  dev_feed_pump: choice(DEVICE, 'Feeding pump'),
  dev_suction: choice(DEVICE, 'เครื่องดูดเสมหะ'),
  dev_colostomy: choice(DEVICE, 'Colostomy'),
  device_issue: reportText,

  // ---------- 11. สิ่งผิดปกติ ----------
  incident_types: z.array(z.string().trim().min(1).max(40)).max(20).optional().nullable(),
  incident_detail: reportText,
  rn_notified_at: time.optional().nullable(),
  rn_notified_to: optionalText,

  /* ---------- 12. กายภาพบำบัด ----------
     ใช้เฉพาะเคสสายกายภาพ (หน้าเว็บเลือกฟอร์มจากประเภทเคส) — เคสอื่นไม่เห็นช่องพวกนี้
     แต่ schema เดียวกันทั้งหมด เพราะเป็นรายงานตารางเดียวกัน และเคสหนึ่งอาจมีทั้งสองแบบได้ */
  physio_treatments: z.array(z.string().trim().min(1).max(40)).max(20).optional().nullable(),
  assist_level: choice(
    ['independent', 'supervision', 'min_assist', 'mod_assist', 'max_assist', 'dependent'],
    'ระดับการช่วยเหลือ',
  ),
  walk_aid: choice(['none', 'cane', 'walker', 'wheelchair', 'unable'], 'อุปกรณ์ช่วยเดิน'),
  walk_distance_m: amount(5000, 'ระยะทางที่เดินได้', 'เมตร', { integer: false }),
  post_pain_score: vital(0, 10, 'ระดับความเจ็บปวดหลังทำ', '(0–10)'),
  post_bp_systolic: vital(40, 300, 'ความดันตัวบนหลังทำ', 'mmHg'),
  post_bp_diastolic: vital(20, 200, 'ความดันตัวล่างหลังทำ', 'mmHg'),
  post_pulse: vital(20, 250, 'ชีพจรหลังทำ', 'ครั้ง/นาที'),
  post_spo2: vital(50, 100, 'ออกซิเจนปลายนิ้วหลังทำ', '%'),
  home_program: choice(DONE, 'โปรแกรมที่บ้าน'),

  /* แบบบันทึกการตรวจรักษาของนักกายภาพ (2 พ.ย. 2569) — ส่วนสูง + บันทึกตรวจรักษา 4 ช่อง
     น้ำหนัก/สัญญาณชีพใช้คอลัมน์เดิม · BMI คำนวณหน้าเว็บ ไม่เก็บ */
  height_cm: vital(30, 250, 'ส่วนสูง', 'ซม.', { integer: false }),
  chief_complaint: reportText,
  physical_exam: reportText,
  diagnosis: reportText,
  treatment_plan: reportText,
  /* SODIAP (11 พ.ย. 2569) — S/O/D/P ใช้ 4 คอลัมน์ข้างบนต่อ · เพิ่ม Intervention กับ Assessment */
  intervention: reportText,
  assessment: reportText,

  // ---------- ข้อความสรุป (ใช้ทั้งฟอร์มสั้นและฟอร์มเต็ม) ----------
  symptoms: reportText,
  care_given: reportText,
  intake_output: reportText,
  follow_up: reportText,
  note: reportText,
});

/**
 * ช่องที่เป็น "ข้อมูลกำกับ" ไม่ใช่เนื้อหาของรายงาน
 * กรอกมาแค่พวกนี้ = ยังไม่ได้บันทึกอะไรเลย (ประเภทรายงานมีค่าปริยายอยู่แล้ว เวรก็เลือกไว้ตั้งแต่เปิดฟอร์ม)
 */
const REPORT_META_FIELDS = ['visit_id', 'report_date', 'report_time', 'shift', 'report_type'];

/** ทุกช่องที่นับว่าเป็นเนื้อหา — ดึงจากรูปร่างของ schema เอง เพิ่มช่องใหม่แล้วไม่ต้องมาต่อรายการที่นี่อีก */
export const REPORT_CONTENT_FIELDS = Object.keys(reportFields.shape).filter(
  (f) => !REPORT_META_FIELDS.includes(f),
);

/**
 * รายงานที่ไม่มีเนื้อหาเลย (มีแต่วันที่) ไม่ควรมีอยู่ — เป็นแถวที่บอกคนอ่านว่า "วันนั้นมีการบันทึก"
 * ทั้งที่ไม่มีอะไรให้อ่าน ซึ่งเข้าใจผิดง่ายกว่าการไม่มีแถวนั้นเลย
 *
 * false นับเป็นเนื้อหา ("ไม่ได้อาบน้ำ" คือคำตอบ ไม่ใช่ช่องว่าง) แต่ array ว่างไม่นับ
 *
 * export ออกไปด้วยเพราะตอน "แก้" ต้องตรวจกับผลลัพธ์หลังรวมของเดิม ไม่ใช่กับเฉพาะช่องที่ส่งมา
 * (ส่ง symptoms: null มาช่องเดียวเพื่อล้างข้อความทิ้ง ก็ทำให้รายงานทั้งใบว่างได้เหมือนกัน)
 */
/* รูปที่แนบกับรายงาน (หลายรูป · ตาราง case_report_images) — ไม่ใช่คอลัมน์ของ case_reports จึงอยู่นอก reportFields
   attach_images = รูปใหม่ (data URL) · remove_image_ids = รูปเดิมที่สั่งลบ (ตอนแก้) */
export const MAX_REPORT_IMAGES = 10;
const reportImageFields = {
  attach_images: z.array(imageSchema).max(6, 'แนบรูปได้ครั้งละไม่เกิน 6 รูป').optional().nullable(),
  remove_image_ids: z.array(z.number().int().positive()).max(MAX_REPORT_IMAGES).optional().nullable(),
};

export const hasReportContent = (row) =>
  (row?.attach_images?.length ?? 0) > 0 ||
  (row?.image_count ?? 0) > 0 || // รูปเดิมที่เหลืออยู่ (route นับให้ตอนแก้)
  REPORT_CONTENT_FIELDS.some((f) => {
    const v = row?.[f];
    if (v == null) return false;
    if (Array.isArray(v)) return v.length > 0;
    return String(v).trim() !== '';
  });

/* รหัสคำขอจากหน้าเว็บ — กันรายงานซ้ำเมื่อเน็ตหลุดแล้วกดใหม่ หรือไคลเอนต์ retry POST เดิม
   (Codex ข้อ 6 · 8 พ.ย. 2569) · ไม่บังคับ เพราะหน้าเว็บรุ่นเก่ายังไม่ส่งมา
   หนึ่งกะมีรายงานหลายใบได้โดยตั้งใจ จึงกันซ้ำที่ "คำขอ" ไม่ใช่ที่ visit_id */
export const createReportSchema = reportFields
  .extend(reportImageFields)
  .extend({ request_id: z.string().uuid('รหัสคำขอต้องเป็น UUID').optional() })
  .superRefine((v, ctx) => {
  if (hasReportContent(v)) return;
  ctx.addIssue({
    code: 'custom',
    path: ['symptoms'],
    message: 'กรุณากรอกอย่างน้อยหนึ่งช่อง (สัญญาณชีพ อาการ หรือการดูแลที่ให้)',
  });
});

/**
 * แก้รายงาน — ส่งมาเฉพาะช่องที่เปลี่ยน (ช่องที่ไม่ส่งมาคงของเดิมไว้)
 * จึงตรวจ "ต้องมีเนื้อหา" ตรงนี้ไม่ได้ ต้องตรวจหลังรวมกับของเดิมที่ชั้น route ด้วย hasReportContent
 */
export const updateReportSchema = reportFields.extend(reportImageFields);

/**
 * ตัวกรองของคลังรายงาน — เคสที่ดูแลต่อเนื่องบันทึกวันละ 2–4 ครั้ง ครึ่งปีก็หลายร้อยใบ
 * ส่งกลับทั้งหมดในครั้งเดียวไม่ไหวทั้งฝั่งเน็ตของพนักงานและฝั่งหน้าจอ
 *
 * type = 'abnormal' หมายถึง "ไม่ใช่รอบปกติ" (อาการเปลี่ยน + เหตุการณ์) รวมกัน
 * เป็นสิ่งที่ถูกถามหาบ่อยที่สุดเวลาไล่ย้อนหลัง ("เดือนนี้มีอะไรผิดปกติบ้าง")
 */
export const reportQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'เดือนต้องอยู่ในรูปแบบ YYYY-MM').optional(),
  type: z.enum(['routine', 'change', 'incident', 'abnormal']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  per_page: z.coerce.number().int().min(1).max(100).default(20),
});


// ---------- ระบบเช็คอิน (ฝั่ง admin) ----------

// geocode ที่อยู่เป็นพิกัด (ผ่าน server) — ตั้งพิกัดเคส
export const geocodeSchema = z.object({
  address: z.string().trim().min(1, 'กรุณากรอกที่อยู่'),
});

// อ่านพิกัดจากลิงก์ Google Maps ที่ผู้ใช้วางมา
export const mapLinkSchema = z.object({
  url: z.string().trim().min(1, 'กรุณาวางลิงก์ Google Maps'),
});

// ค้นหาสถานที่จากการพิมพ์ชื่อ/ที่อยู่
// near_lat/near_lng = พิกัดที่หน้าเว็บมีอยู่แล้ว ส่งมาเพื่อให้ผลใกล้จุดนั้นขึ้นก่อน (ไม่บังคับ)
// ส่งมาไม่ครบคู่ = ไม่เอนเอียง ไม่ใช่ error — เป็นแค่ตัวช่วย ไม่ควรทำให้ค้นหาไม่ได้
export const placeSearchSchema = z.object({
  query: z.string().trim().min(1, 'กรุณาพิมพ์ชื่อสถานที่ที่ต้องการค้นหา'),
  near_lat: z.coerce.number().min(-90).max(90).optional().nullable(),
  near_lng: z.coerce.number().min(-180).max(180).optional().nullable(),
});

// admin แก้กะที่เช็คอินผิดพลาด — ปิดกะที่ค้าง / แก้เวลา / เคลียร์ธงนอกพื้นที่
// เวลาเป็น ISO timestamp เต็ม (มี timezone) เพราะเป็น TIMESTAMPTZ ในฐานข้อมูล
const isoDateTime = z.string().datetime({ offset: true, message: 'ต้องเป็นเวลา ISO (เช่น 2026-07-24T09:00:00+07:00)' });
export const adjustVisitSchema = z
  .object({
    check_in_at: isoDateTime.nullable(),
    check_out_at: isoDateTime.nullable(),
    status: z.enum(VISIT_STATUSES, { errorMap: () => ({ message: 'สถานะวันนัดไม่ถูกต้อง' }) }),
    location_flagged: z.boolean(),
    // เหตุผลที่แก้ — บังคับเมื่อแตะฐานค่าจ้าง (เวลาเข้า/ออก/สถานะ) ลงประวัติเคสคู่กับค่าเดิม→ค่าใหม่
    reason: z.string().trim().max(300),
  })
  .partial()
  .superRefine((v, ctx) => {
    const touchesPayBasis = ['check_in_at', 'check_out_at', 'status'].some((k) => k in v);
    if (touchesPayBasis && (v.reason ?? '').length < 3) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: 'กรุณาระบุเหตุผลที่แก้กะนี้' });
    }
    /* เวลาออกต้องมาหลังเวลาเข้า — ไม่งั้นได้กะที่ทำงานติดลบ แล้วไปหักชั่วโมงของกะอื่น
       ในสรุปค่าตอบแทน (SUM(check_out_at - check_in_at) ของทั้งเดือนรวมกันเป็นก้อนเดียว)
       ตรวจได้ที่นี่เฉพาะตอนส่งมาครบคู่ — ส่งมาช่องเดียวต้องเทียบกับค่าที่มีอยู่ใน DB (ดู route) */
    if (v.check_in_at && v.check_out_at && Date.parse(v.check_out_at) <= Date.parse(v.check_in_at)) {
      ctx.addIssue({ code: 'custom', path: ['check_out_at'], message: 'เวลาออกต้องมาหลังเวลาเข้า' });
    }
  });

/**
 * อนุมัติ/ไม่อนุมัติค่าจ้างของกะ (ทีละหลายกะได้)
 * เหตุผลบังคับเฉพาะตอน "ไม่อนุมัติ" — เป็นสิ่งเดียวที่พนักงานจะได้รู้ว่าทำไมกะนั้นไม่ได้เงิน
 */
export const decidePaySchema = z
  .object({
    visit_ids: z.array(z.number().int().positive()).min(1, 'กรุณาเลือกกะที่จะอนุมัติ').max(500),
    approve: z.boolean(),
    reason: z.string().trim().max(500).optional().nullable(),
  })
  .superRefine((v, ctx) => {
    if (!v.approve && !v.reason) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: 'กรุณาระบุเหตุผลที่ไม่อนุมัติ' });
    }
  });

// รายการมาทำงาน (admin) — เดือน + กรองพนักงาน (เว้นได้ทั้งคู่)
export const attendanceQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'เดือนต้องอยู่ในรูปแบบ YYYY-MM').optional(),
  employee_id: z.string().trim().min(1).optional(),
});

// ปฏิทินตารางงาน — ต้องระบุทั้งปีและเดือน (ต่างจาก periodSchema ที่เว้นได้)
// employee_id เว้นว่าง = ดูตารางของทุกคนรวมกัน
export const calendarQuerySchema = z.object({
  year: z.string().regex(/^\d{4}$/, 'ปีต้องเป็นตัวเลข 4 หลัก (ค.ศ.)'),
  month: z.string().regex(/^(0[1-9]|1[0-2])$/, 'เดือนต้องเป็น 01–12'),
  employee_id: z.string().trim().min(1).optional(),
});

export const listQuerySchema = z.object({
  q: z.string().trim().optional(),
  // สถานะจริงใน DB หรือสถานะตามวันที่ของเคสที่จับคู่แล้ว (CASE_STAGES) — ช่องเดียวกันในหน้ารายการเคส
  status: z.enum([...CASE_STATUSES, ...CASE_STAGES]).optional(),
  case_type: z.enum(CASE_TYPES).optional(),
  // ประเภทบริการ — เกณฑ์เดียวกับกราฟหน้าภาพรวม (ดู PHYSIO_CASE_SQL ใน cases/repo.js)
  service_kind: z.enum(SERVICE_KINDS).optional(),
  assigned_to: z.string().trim().optional(),
  /* ตัวกรอง "ของค้าง" — ปลายทางของแถวในกระดิ่งแจ้งเตือน (ดู notify/alerts.js)
     ทั้งสามตัวไม่ใช่สถานะใน DB แต่คิดจากข้อมูลอื่นของเคส เกณฑ์อยู่ใน cases/repo.js ที่เดียว

     รับเฉพาะ 'yes' ไม่ใช่ boolean ทั่วไป เพราะมันมาจาก query string ซึ่ง '0'/'false'
     เป็นสตริงที่ truthy ทั้งคู่ — ตัวกรองที่เปิดเองเมื่อส่งค่าอะไรมาก็ได้คือกับดัก */
  no_staff_pay: z.literal('yes').optional(),
  overdue_close: z.literal('yes').optional(),
  pack_done: z.literal('yes').optional(), // ใช้ครบแพ็กแล้วยังไม่ปิดเคส (19 ธ.ค. 2569)
  closed_no_invoice: z.literal('yes').optional(),
  ending_soon: z.literal('yes').optional(),
  year: z.string().regex(/^\d{4}$/).optional(),
  month: z.string().regex(/^(0[1-9]|1[0-2])$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  per_page: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.enum(['case_id', 'title', 'start_date', 'created_at']).default('case_id'),
  order: z.enum(['asc', 'desc']).default('asc'),
});
