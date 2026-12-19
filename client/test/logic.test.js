/**
 * เทสตรรกะฝั่งหน้าเว็บ — ฟังก์ชันบริสุทธิ์ที่ตัวเลข/ข้อความบนจอทั้งระบบพึ่งอยู่
 *
 * ใช้ตัวรันเทสที่ติดมากับ Node (node --test) ไม่ได้เพิ่ม dependency ใหม่เข้าโปรเจค —
 * ไฟล์พวกนี้เป็น .js ล้วน ไม่มี JSX จึง import ตรงๆ ได้โดยไม่ต้องมี bundler มาแปลงก่อน
 *
 * ที่เลือกเทสคือของที่ "ผิดแล้วดูไม่ออก": เงิน วันที่ เวลา และการตัดสินสิทธิ์ —
 * ไม่ใช่การวาดหน้าจอซึ่งเห็นด้วยตาอยู่แล้วว่าเพี้ยน
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatBaht, amountText, bahtText, stampText, docDate, durationText,
  distanceText, ageFromBirthDate, toBuddhistYear, formatPeriod, todayTH,
} from '../src/labels.js';
import { dayLabel, timeRange, CAL_STATES, parseTime } from '../src/lib/calendarUi.js';
import { ISSUER, TRANSFER_ACCOUNT_TEXT, TRANSFER_PAYMENT_INSTRUCTION } from '../src/lib/issuer.js';
import { customerAddonDescription, customerItemDescription } from '../src/lib/customerInvoice.js';
import { endDateFor, packQty, packUnit, scaleByQty } from '../src/lib/caseRounds.js';
import { packQtyText, physioSessionsText } from '../src/labels.js';

describe('เอกสารลูกค้า HomeCare', () => {
  test('ข้อมูลผู้ออกและบัญชีรับโอนตรงกับบิลจริง', () => {
    assert.equal(ISSUER.brand, 'คิน เวลเนส สหคลินิก');
    assert.equal(ISSUER.name, 'บริษัท ทีทรี สโตรก เนอสซิ่งโฮม จำกัด (สำนักงานใหญ่)');
    assert.equal(ISSUER.taxId, '0105561155236');
    assert.equal(ISSUER.tel, '061-881-9399');
    assert.equal(ISSUER.transfer.copyNumber, '0471475769');
    assert.match(TRANSFER_ACCOUNT_TEXT, /047-1-47576-9/);
    assert.match(TRANSFER_PAYMENT_INSTRUCTION, /LINE KIN HomeCare/);
  });

  test('เอกสารลูกค้าซ่อนชื่อบริการ/ของเช่า แต่ซื้อขาดคงชื่อสินค้าจริง', () => {
    const item = {
      items: [{ seq: 1 }, { seq: 2 }, { seq: 3 }],
      addons: [
        { name: 'เตียงผู้ป่วย', kind: 'rent' },
        { name: 'เครื่องวัดความดัน', kind: 'sale' },
      ],
    };
    assert.equal(customerItemDescription(item, 0), 'ค่าบริการทางการแพทย์');
    assert.equal(customerItemDescription(item, 1), 'ค่าบริการทางการแพทย์');
    assert.equal(customerItemDescription(item, 2), 'เครื่องวัดความดัน');
    assert.equal(customerAddonDescription({ name: 'ของเก่าไม่มี kind' }), 'ค่าบริการทางการแพทย์');
  });
});

describe('stampText — เวลาในประวัติการทำรายการ', () => {
  test('ค่าที่ไม่มีโซนเวลา = เวลาไทยอยู่แล้ว ห้ามบวกเพิ่มอีก 7 ชั่วโมง', () => {
    // เคยเป็นบั๊ก: 16:57 ในฐานข้อมูลขึ้นเป็น 23:57 บนหน้าจอ เพราะถูกอ่านเป็น UTC แล้วแปลงซ้ำ
    assert.match(stampText('2026-08-19 16:57:38'), /16:57$/);
    assert.match(stampText('2026-08-19T16:57:38'), /16:57$/);
  });

  test('ค่าที่มีโซนเวลามาด้วย ยังแปลงตามปกติ', () => {
    assert.match(stampText('2026-08-19T09:57:38Z'), /16:57$/); // UTC+7
  });

  test('ค่าว่าง/ขยะ ไม่ทำให้หน้าพัง', () => {
    assert.equal(stampText(null), '—');
    assert.equal(stampText(''), '—');
    assert.equal(stampText('ไม่ใช่วันที่'), '—');
  });
});

describe('ตัวเลขเงิน', () => {
  test('formatBaht ใส่สัญลักษณ์บาทและคั่นหลักพัน', () => {
    assert.match(formatBaht(25887.5), /25,887/);
    assert.match(formatBaht(0), /0/);
  });

  test('amountText บนเอกสารมีทศนิยมสองตำแหน่งเสมอ', () => {
    assert.equal(amountText(12000), '12,000.00');
    assert.equal(amountText(687.5), '687.50');
    assert.equal(amountText(null), '0.00');
  });

  test('bahtText อ่านเป็นตัวหนังสือตามหลักเลขไทย', () => {
    assert.equal(bahtText(12000), 'หนึ่งหมื่นสองพันบาทถ้วน');
    assert.equal(bahtText(21), 'ยี่สิบเอ็ดบาทถ้วน');
    assert.equal(bahtText(0), 'ศูนย์บาทถ้วน');
    assert.equal(bahtText(1000000), 'หนึ่งล้านบาทถ้วน');
  });

  test('bahtText มีสตางค์เมื่อยอดไม่ลงตัว', () => {
    assert.equal(bahtText(687.5), 'หกร้อยแปดสิบเจ็ดบาทห้าสิบสตางค์');
  });
});

describe('วันที่และเวลา', () => {
  test('docDate เป็น วัน-เดือน-พ.ศ.', () => {
    assert.equal(docDate('2026-07-22'), '22-07-2569');
    assert.equal(docDate(null), '—');
    assert.equal(docDate('ขยะ'), '—');
  });

  test('todayTH คืนรูปแบบ YYYY-MM-DD', () => {
    assert.match(todayTH(), /^\d{4}-\d{2}-\d{2}$/);
  });

  test('toBuddhistYear บวก 543', () => {
    assert.equal(toBuddhistYear(2026), '2569');
  });

  test('formatPeriod อ่านเป็นเดือนไทย', () => {
    assert.equal(formatPeriod('2026', '08'), 'สิงหาคม 2569');
    assert.equal(formatPeriod('2026'), 'ปี 2569');
    assert.equal(formatPeriod(null), 'ทุกช่วงเวลา');
  });

  test('durationText แปลงนาทีเป็นชั่วโมง', () => {
    assert.match(durationText(90), /1/);
    assert.match(durationText(90), /30/);
  });
});

describe('ระยะทางและอายุ', () => {
  test('distanceText ต่ำกว่ากิโลเมตรบอกเป็นเมตร', () => {
    assert.match(distanceText(250), /250/);
  });

  test('ageFromBirthDate คืนตัวเลขที่สมเหตุผล', () => {
    const born = new Date();
    born.setFullYear(born.getFullYear() - 30);
    const iso = born.toISOString().slice(0, 10);
    assert.equal(ageFromBirthDate(iso), 30);
  });

  test('ไม่มีวันเกิด = ไม่เดาอายุให้', () => {
    assert.equal(ageFromBirthDate(null), null);
  });
});

describe('ตัวช่วยของปฏิทิน', () => {
  test('dayLabel บอกทั้งชื่อวันและวันที่ (ใช้ในโหมดการ์ดบนมือถือ)', () => {
    const label = dayLabel('2026-08-13');
    assert.match(label, /13/);
    assert.ok(label.length > 3, 'ต้องมีชื่อวันนำหน้า ไม่ใช่เลขวันเปล่าๆ');
  });

  test('timeRange รวมเวลาเข้า–ออกเป็นช่วงเดียว', () => {
    assert.equal(timeRange({ planned_start: '09:00', planned_end: '12:00' }), '09:00–12:00');
    assert.equal(timeRange({ planned_start: '09:00' }), '09:00');
    assert.equal(timeRange({}), null);
  });

  test('สถานะกะบนปฏิทินต้องไม่มี cancelled (server ตัดออกตั้งแต่ต้นทาง)', () => {
    assert.ok(!CAL_STATES.includes('cancelled'));
    assert.equal(CAL_STATES.length, 5);
  });
});

describe('parseTime — เวลาที่พิมพ์เองในกล่องย้ายกะ', () => {
  test('รูปแบบที่คนพิมพ์จริงได้ HH:MM เดียวกัน', () => {
    for (const t of ['9:30', '09:30', '9.30', '930', '0930', '9 30']) assert.equal(parseTime(t), '09:30', t);
    assert.equal(parseTime('9'), '09:00');
    assert.equal(parseTime('23:59'), '23:59');
    assert.equal(parseTime(' 14:05 '), '14:05');
  });
  test('ว่าง = ไม่ได้กรอก (ใช้เวลาเดิม) · ไม่ใช่เวลา = null', () => {
    assert.equal(parseTime(''), '');
    assert.equal(parseTime('   '), '');
    for (const t of ['24:00', '12:60', 'abc', '9:3x', '12345', '-1']) assert.equal(parseTime(t), null, t);
  });
});

describe('ซื้อหลายแพ็ก (pkg_quantity · 17 พ.ย. 2569) — ตัวเลขในฟอร์มเปิดเคส', () => {
  test('จำนวนว่าง/ผิดรูป = 1 แพ็ก', () => {
    assert.equal(packQty(''), 1);
    assert.equal(packQty(null), 1);
    assert.equal(packQty('0'), 1);
    assert.equal(packQty('-2'), 1);
    assert.equal(packQty('abc'), 1);
    assert.equal(packQty('3'), 3);
    assert.equal(packQty(2.7), 2);
  });

  test('วันสิ้นสุดยืดตามจำนวน: รายเดือน × 2 = 60 วัน · รายสัปดาห์ × 2 = 14 วัน · ไม่รู้หมวด = null', () => {
    assert.equal(endDateFor('2026-11-17', 'monthly'), '2026-12-16');
    assert.equal(endDateFor('2026-11-17', 'monthly', 2), '2027-01-15');
    assert.equal(endDateFor('2026-11-17', 'weekly', '2'), '2026-11-30');
    assert.equal(endDateFor('2026-11-17', 'daily', 3), '2026-11-19');
    assert.equal(endDateFor('2026-11-17', undefined, 2), null);
    assert.equal(endDateFor('', 'monthly', 2), null);
  });

  test('เปลี่ยนจำนวน = ค่าบริการ/ค่าจ้างปรับตามสัดส่วน (ราคาต่อรองคงอยู่) · ช่องว่างคงว่าง', () => {
    assert.equal(scaleByQty('28000', '1', '2'), '56000');
    assert.equal(scaleByQty('56000', 2, 1), '28000');
    assert.equal(scaleByQty('84000', '3', '4'), '112000');
    assert.equal(scaleByQty('10000', '3', '2'), '6666.67', 'ปัดสตางค์');
    assert.equal(scaleByQty('', '1', '2'), '');
    assert.equal(scaleByQty('0', '1', '3'), '0');
    // พิมพ์ลบช่องจำนวนชั่วคราว ('' = 1) แล้วพิมพ์ 2 — ไปกลับแล้วต้องได้ยอดเดิม
    assert.equal(scaleByQty(scaleByQty('30000', '3', ''), '', '3'), '30000');
  });

  test('ข้อความ × N บนหน้าเคส/รายการเคส', () => {
    assert.equal(packQtyText({ pkg_quantity: 1, format_category: 'monthly' }), null);
    assert.equal(packQtyText({ pkg_quantity: 2, format_category: 'monthly' }), '× 2 เดือน');
    assert.equal(packQtyText({ pkg_quantity: 3, format_category: 'weekly' }), '× 3 สัปดาห์');
    assert.equal(packQtyText({ pkg_quantity: 2, physio_package_id: 5 }), '× 2 แพ็ก');
    assert.equal(physioSessionsText({ physio_sessions: 10, pkg_quantity: 1, physio_package_id: 5 }), '10 ครั้ง');
    assert.equal(physioSessionsText({ physio_sessions: 20, pkg_quantity: 2, physio_package_id: 5 }), 'รวม 20 ครั้ง');
    assert.equal(packUnit('daily'), 'วัน');
    assert.equal(packUnit(undefined), 'แพ็ก');
  });
});

/* ---------- รายได้ตาม BU ชุดใหม่ (lib/revenueReport.js · 20 พ.ย. 2569) ---------- */
import * as rr from '../src/lib/revenueReport.js';

describe('รายได้ตาม BU: ช่วงเวลา · ตัวเลข · CSV', () => {
  test('ลูกศรเลื่อนช่วงเดือนทีละเดือน และไม่เกินวันนี้', () => {
    assert.deepEqual(rr.stepRange('2026-11-01', '2026-11-20', -1, '2026-11-20'), ['2026-10-01', '2026-10-31']);
    assert.deepEqual(rr.stepRange('2026-10-01', '2026-10-31', 1, '2026-11-20'), ['2026-11-01', '2026-11-20']);
    assert.deepEqual(rr.stepRange('2026-11-10', '2026-11-16', -1, '2026-11-20'), ['2026-11-03', '2026-11-09']);
  });

  test('ชื่อช่วง: ตัวเลือกด่วน · เดือนเต็ม · ไม่มีชื่อ', () => {
    assert.equal(rr.rangeName('2026-11-01', '2026-11-20', '2026-11-20'), 'เดือนนี้');
    assert.match(rr.rangeName('2026-09-01', '2026-09-30', '2026-11-20'), /2569/);
    assert.equal(rr.rangeName('2026-09-03', '2026-09-10', '2026-11-20'), null);
  });

  test('เปลี่ยนแปลง/สัดส่วน: ฐานศูนย์ = null (หน้าเว็บเขียน —)', () => {
    assert.equal(rr.change(120, 100), 20);
    assert.equal(rr.change(5, 0), null);
    assert.equal(rr.pct(1, 4), 25);
    assert.equal(rr.pct(1, 0), null);
    assert.equal(rr.pctText(null), '—');
  });

  test('กำไรขั้นต้นตามเกณฑ์ที่เลือก', () => {
    const row = { cash: 10000, recognized: 4000, cost: 3000 };
    assert.deepEqual(rr.marginOf(row, 'cash'), { revenue: 10000, cost: 3000, profit: 7000, margin: 70 });
    assert.deepEqual(rr.marginOf(row, 'recognized'), { revenue: 4000, cost: 3000, profit: 1000, margin: 25 });
    assert.equal(rr.marginOf({ cash: 0, recognized: 0, cost: 500 }, 'cash').margin, null);
  });

  test('CSV ภาพรวม: แถว BU + รวม + แนวโน้ม · BU "ไม่ระบุบริการ" โผล่เมื่อมีเงินเท่านั้น', () => {
    const zero = { homecare: 0, physio: 0, procedure: 0, rent: 0, sale: 0, other: 0 };
    const d = {
      from: '2026-11-01', to: '2026-11-20', previous: { from: '2026-10-01', to: '2026-10-31' }, last_year: { from: '2025-11-01', to: '2025-11-20' },
      current: { ...zero, homecare: 100000, rent: 5000 }, previous_totals: { ...zero, homecare: 80000 }, last_year_totals: { ...zero, homecare: 50000 },
      targets: { homecare: 90000, physio: null, procedure: null, rent: null, sale: null },
      trend: [{ month: '2026-11', values: { ...zero, homecare: 100000 }, total: 105000, last_year_total: 50000, target_total: 135000 }],
    };
    const { header, lines } = rr.overviewCsv(d);
    assert.equal(header.length, 8);
    const names = lines.map((l) => l[0]);
    assert.ok(!names.includes('ไม่ระบุบริการ'));
    const hc = lines.find((l) => l[0] === 'Homecare');
    assert.deepEqual(hc, ['Homecare', 100000, 80000, 25, 50000, 100, 90000, 111.11]);
    const total = lines.find((l) => l[0] === 'รวม');
    assert.equal(total[1], 105000);
    assert.equal(total[6], 90000, 'เป้ารวมนับเฉพาะ BU ที่ตั้ง');
    assert.ok(lines.some((l) => l[0] === '2026-11' && l.at(-1) === 135000));
  });

  test('CSV ลูกหนี้: แถวรวมเท่าผลรวมทุก BU', () => {
    const aging = [{ key: 'current', label: 'ยังไม่ถึงกำหนด' }, { key: 'd90', label: 'เกิน 90 วัน' }];
    const d = {
      today: '2026-11-20', aging,
      by_bu: [{ bu: 'homecare', current: 100, d90: 50, total: 150 }, { bu: 'rent', current: 0, d90: 20, total: 20 }],
      invoices: [{ invoice_id: 'I1', customer: 'A', case_id: null, issue_date: '2026-01-01', due_date: null, days_overdue: 300, bucket: 'd90', balance: 70, parts: { homecare: 50, rent: 20 } }],
    };
    const { lines } = rr.receivablesCsv(d);
    assert.deepEqual(lines.find((l) => l[0] === 'รวม'), ['รวม', 100, 70, 170]);
    assert.ok(lines.some((l) => l[0] === 'I1' && l[7] === 'เกิน 90 วัน'));
  });
});

describe('ตำแหน่งสูงกว่าแพ็กเกจไปแทนได้ (19 ธ.ค. 2569)', async () => {
  const { coverPositionsForCase, coverText, positionsForCase } = await import('../src/labels.js');

  test('ซื้อ NA: PN และ RN ไปแทนได้ · CG ไม่ได้', () => {
    const c = { pkg_staff_tier: 'NA' };
    assert.deepEqual(positionsForCase(c), ['assistant_nurse']);
    assert.deepEqual(coverPositionsForCase(c), ['practical_nurse', 'nurse']);
    assert.equal(coverText(c, 'practical_nurse'), 'PN แทน NA');
    assert.equal(coverText(c, 'assistant_nurse'), null);
    assert.equal(coverText(c, 'caregiver'), null);
  });

  test('ไล่ขั้น CG < NA < PN < RN · RN ไม่มีใครสูงกว่า', () => {
    assert.deepEqual(coverPositionsForCase({ pkg_staff_tier: 'CG' }), ['assistant_nurse', 'practical_nurse', 'nurse']);
    assert.deepEqual(coverPositionsForCase({ pkg_staff_tier: 'PN' }), ['nurse']);
    assert.equal(coverPositionsForCase({ pkg_staff_tier: 'RN' }), null);
  });

  test('กายภาพ / ยังไม่เลือกบริการ = ไม่มีกลุ่มไปแทน', () => {
    assert.equal(coverPositionsForCase({ service_kind: 'physio', pkg_staff_tier: 'NA' }), null);
    assert.equal(coverPositionsForCase({ physio_package_id: 3 }), null);
    assert.equal(coverPositionsForCase({}), null);
    assert.equal(coverText(null, 'nurse'), null);
  });
});
