import * as cases from '../cases/repo.js';
import * as invoices from '../invoices/repo.js';
import * as payroll from '../payroll/repo.js';
import { can } from '../lib/auth.js';
import { todayTH, unstaffedToday } from './repo.js';
import { attentionCount as partnerAttentionCount } from '../partners/repo.js';
import { pendingCount as proposalCount } from '../cases/proposals.js';

/**
 * ของค้างทั้งระบบสำหรับกระดิ่งแจ้งเตือนบนแถบเมนู
 *
 * ตัวเลขทุกตัวมาจาก repo ของหน้าที่มันชี้ไป ไม่ได้เขียน query ใหม่ที่นี่ —
 * กระดิ่งที่บอกเลขไม่ตรงกับหน้าที่กดเข้าไปคือกระดิ่งที่คนเลิกเชื่อตั้งแต่ครั้งที่สอง
 * (attendance.exceptions ใช้ฟังก์ชันตัวเดียวกับป้ายตัวเลขบนแท็บ "รายการต้องตรวจ"
 *  ส่วน unstaffed ใช้ตัวเดียวกับอีเมลสรุปประจำวัน)
 *
 * ยิงทุก query พร้อมกัน — กระดิ่งถูกเรียกตอนเปิดหน้าเว็บ ไม่ควรต่อคิวรอกันเอง
 */
/**
 * คีย์ที่ collectAlerts คืนมา — สัญญาระหว่าง server กับ client/src/lib/alertDefs.js
 *
 * ใช้จริงในการประกอบ payload ด้านล่าง (ไม่ใช่รายการประดับ) — repo ตัวไหนเลิกคืนคีย์ไหน
 * ค่าจะกลายเป็น 0 ให้เห็นทันที ไม่ใช่คีย์หายไปเงียบๆ แล้วหน้าเว็บซ่อนแถวนั้นทิ้ง
 * และมีเทสคุมว่าป้ายภาษาไทยฝั่งหน้าเว็บครอบคีย์พวกนี้ครบ
 */
export const ALERT_KEYS = {
  /* ไม่มี missed แยกอีกแถว — กะที่ไม่มีใครเช็คอินอยู่ใน exceptions แล้วทั้งหมด
     (attendanceExceptions มีเงื่อนไข check_in_at IS NULL AND visit_date < today อยู่ในตัว
      และ missedShifts คือเงื่อนไขเดียวกันแต่ย้อนหลังสั้นกว่า จึงเป็นสับเซตเสมอ)
     เคยนับสองแถว แล้วยอดบนกระดิ่งบวกกะเดียวกันสองครั้ง — วัดกับฐานจริงซ้ำ 14 จาก 14 */
  // partner_attention = กะที่ส่งให้พาร์ทเนอร์แล้วยังไม่มีคน (ใกล้นัด 24 ชม.) หรือพาร์ทเนอร์ปฏิเสธ (partners/repo.js)
  attendance: ['exceptions', 'unstaffed_today', 'partner_attention'],
  payroll: ['unreleased', 'unbatched', 'draft_runs'],
  // visit_proposals = เวลาที่นักกายภาพเสนอ รออนุมัติ (cases/proposals.js · 30 พ.ย. 2569)
  cases: ['unassigned', 'overdue_close', 'pack_done', 'ending_soon', 'no_staff_pay', 'closed_no_invoice', 'visit_proposals'],
  invoices: ['overdue', 'draft_stale', 'data_stale'],
};

/** หยิบเฉพาะคีย์ตามสัญญา และเติม 0 ให้คีย์ที่ repo ไม่ได้คืนมา */
const pick = (group, counts) =>
  Object.fromEntries(ALERT_KEYS[group].map((k) => [k, Number(counts?.[k] ?? 0)]));

export async function collectAlerts(user) {
  /* วันนี้ (ตามนาฬิกาฐานข้อมูล) ใช้แค่สองกลุ่ม — ค่าตอบแทน กับ กะวันนี้ที่ยังไม่มีคน
     กลุ่มอื่นไม่ต้องรอ ยิงพร้อมกันได้เลย (ปรับความเร็ว 13 พ.ย. 2569 · เดิมทุกกลุ่มรอคิวรีวันที่ก่อนหนึ่งรอบ)
     ขอวันที่เฉพาะเมื่อมีกลุ่มที่ต้องใช้ — ฟังก์ชันและผลลัพธ์ทุกตัวเหมือนเดิม */
  let todayPromise = null;
  const today = () => (todayPromise ??= todayTH().then((r) => r.today));

  /* ค่าตอบแทนพนักงานเป็น manager-only (requireManager หน้า /api/payroll)
     ตัดทั้งกลุ่มออกจาก payload ของคนที่ไม่ใช่ผู้จัดการ ไม่ใช่ส่งไปแล้วให้หน้าเว็บซ่อน —
     ไม่งั้น HR เห็นกระดิ่งบอกว่ามีเงินค้าง 5 เคส แล้วกดเข้าไปเจอ 403
     กลายเป็นแจ้งเตือนที่หลอกให้ไปชนกำแพง */
  /* กติกาเดียวกันกับทุกกลุ่ม: ส่งเฉพาะกลุ่มที่ตำแหน่งนั้นเปิดหน้าได้จริง
     (การเงินเห็นใบแจ้งหนี้ + ค่าตอบแทน · HR/Admin HC เห็นเคส/การมาทำงาน/ใบแจ้งหนี้) */
  const position = user?.position;
  const wantsOffice = can(position, 'office');
  const wantsBilling = can(position, 'billing');
  const wantsPayroll = can(position, 'money');

  const [caseCounts, invoiceCounts, payrollCounts, exceptions, unstaffed, partnerAttention, proposals] = await Promise.all([
    wantsOffice ? cases.alertCounts() : null,
    wantsBilling ? invoices.alertCounts() : null,
    wantsPayroll ? today().then((t) => payroll.alertCounts(t)) : null,
    wantsOffice ? cases.attendanceExceptions() : null,
    wantsOffice ? today().then((t) => unstaffedToday({ today: t })) : null,
    wantsOffice ? partnerAttentionCount().catch(() => 0) : null,
    wantsOffice ? proposalCount().catch(() => 0) : null,
  ]);

  const groups = {};
  if (wantsOffice) {
    groups.cases = pick('cases', { ...caseCounts, visit_proposals: proposals });
    groups.attendance = pick('attendance', {
      exceptions: exceptions.length,
      unstaffed_today: unstaffed.length,
      partner_attention: partnerAttention,
    });
  }
  if (wantsBilling) groups.invoices = pick('invoices', invoiceCounts);
  if (payrollCounts) groups.payroll = pick('payroll', payrollCounts);

  /* ยอดรวมคิดฝั่ง server ไม่ใช่ให้หน้าเว็บบวกเอง — เลขบนกระดิ่งต้องตรงกับสิ่งที่กางออกมาเสมอ
     ถ้าหน้าเว็บบวกเอง วันที่เพิ่มกลุ่มใหม่แล้วลืมแก้ตัวบวก เลขจะเพี้ยนโดยไม่มีอะไรฟ้อง */
  const total = Object.values(groups)
    .flatMap((g) => Object.values(g))
    .reduce((sum, n) => sum + n, 0);

  return { total, groups };
}
