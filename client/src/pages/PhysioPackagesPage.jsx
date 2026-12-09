import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useSheetSwipe } from '../lib/sheetSwipe.js';
import { useScrollLock } from '../lib/scrollLock.js';
import { formatBaht } from '../labels.js';
import LineIcon from '../components/LineIcon.jsx';
import PageRefresh from '../components/PageRefresh.jsx';
import ConfirmButton from '../components/ConfirmButton.jsx';
import { useCanSeeStaffPay } from '../auth.jsx';
import { useToast } from '../toast.jsx';
import { priceRefreshText } from '../lib/customerInvoice.js';

const BLANK = {
  code: '',
  name: '',
  sessions: '',
  duration_months: '',
  original_price: '',
  discount_percent: '',
  discount_amount: '',
  staff_pay: '',
  english_fee: '',
  active: true,
  note: '',
};

const toNum = (v) => (v === '' || v == null ? null : Number(v));

/**
 * ส่วนลดเป็นบาท — สูตรเดียวกับฝั่ง server (physio/repo.js)
 * กรอก % ไว้ให้ใช้ % ก่อน ไม่งั้นใช้จำนวนเงิน · ตัดไม่ให้เกินราคาเต็ม ราคาสุทธิจะได้ไม่ติดลบ
 */
function discountOf(price, percent, amount) {
  if (price == null || price <= 0) return 0;
  const raw = percent != null && percent > 0 ? (price * percent) / 100 : (amount ?? 0);
  return Math.min(Math.max(raw, 0), price);
}

/* ราคาสุทธิ/ส่วนลด/ตกเฉลี่ย/กำไร ที่โชว์ในฟอร์ม "ระหว่างพิมพ์" เท่านั้น
 *
 * 🔴 สูตรนี้ซ้ำกับฝั่ง server (`server/src/physio/repo.js` — discountOf · resolveSpecialPrice)
 *    วันใดแก้ข้างเดียว ตัวเลขที่ผู้จัดการอ่านจากหน้าจอจะไม่ตรงกับยอดที่ระบบบันทึกจริง
 *    และราคาต่อครั้งที่เอาไปแจ้งลูกค้าอาจผิด (ตรวจหน้าเว็บ 26 ต.ค. 2569)
 *
 *    ยอดที่บันทึกจริงมาจาก server เสมอ ตัวเลขชุดนี้จึงเป็นแค่ภาพตัวอย่างก่อนกดบันทึก
 *    ไม่ใช่ตัวเลขที่ผิดอยู่ตอนนี้ — แต่เป็นจุดที่จะเพี้ยนเงียบ ๆ ในอนาคต
 *    🔴 แก้สูตรที่ไหนต้องแก้อีกที่ให้ตรงกันเสมอ จนกว่าจะย้ายไปอยู่ไฟล์กลางที่ใช้ร่วมกันสองฝั่ง
 */
function preview(form) {
  const sessions = toNum(form.sessions);
  const full = toNum(form.original_price);
  const pay = toNum(form.staff_pay);
  const discount = discountOf(full, toNum(form.discount_percent), toNum(form.discount_amount));
  const net = full != null ? full - discount : null;
  return {
    discount,
    net,
    avg: sessions > 0 && net != null ? Math.round(net / sessions) : null,
    // กำไรคิดจากราคาที่ขายจริง (หลังลด) ไม่ใช่ราคาตั้ง — ตั้งส่วนลดแล้วกำไรต้องลดตาม
    profit: net != null && pay != null ? net - pay : null,
  };
}

/**
 * รหัสรันถัดไป PT-<เลขมากสุด + 1> — โชว์ในช่องรหัสตอนเพิ่มแพ็คใหม่ (9 ธ.ค. 2569)
 * สูตรเดียวกับ server (packages/codes.js · nextPhysioCode) ซึ่งเป็นตัวตั้งรหัสจริงตอนบันทึก
 */
const nextCodeOf = (items) => {
  const max = Math.max(0, ...items.map((p) => Number(/^PT-(\d+)$/i.exec(p.code ?? '')?.[1] ?? 0)));
  return `PT-${String(max + 1).padStart(3, '0')}`;
};

/** บรรทัดรองใต้ชื่อแพ็คเกจ: "10 ครั้ง · 3 เดือน" */
const detailLine = (p) =>
  [`${p.sessions} ครั้ง`, p.duration_months && `${p.duration_months} เดือน`].filter(Boolean).join(' · ');

export default function PhysioPackagesPage() {
  // ค่าจ้างพนักงาน/กำไร = เฉพาะผู้จัดการ (server ตัดฟิลด์ออกจาก payload ให้แล้ว ตรงนี้แค่ไม่วาด)
  const seePay = useCanSeeStaffPay();
  const [items, setItems] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null); // null = ปิดฟอร์ม | {} = เพิ่มใหม่ | {...} = แก้ไข

  // คืน promise ออกไปด้วย เพื่อให้ตัวดึงหน้าลงรู้ว่าโหลดเสร็จเมื่อไร (คาวงกลมหมุนไว้จนกว่าจะได้ของจริง)
  const load = () => {
    setLoading(true);
    return api
      .listPhysioPackages()
      .then((v) => { setItems(v); setError(null); })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    load();
  }, []);

  async function remove(p) {
    try {
      await api.deletePhysioPackage(p.physio_package_id);
      load();
    } catch (e) {
      setError(e.message);
    }
  }

  if (error && !items) return <p className="error">{error}</p>;
  if (!items) return <p className="muted">กำลังโหลด…</p>;

  return (
    <PageRefresh onRefresh={load} busy={loading}>
      {error && <p className="error">{error}</p>}

      {/* table-cards: จอมือถือเลิกเป็นตาราง กลายเป็นการ์ดใบละแพ็คเกจ
          ตารางนี้มี 6 คอลัมน์ที่เป็นตัวเลขเกือบทั้งหมด บนจอ 390px ต้องปัดแนวนอนไปอ่านทีละคอลัมน์
          ซึ่งทำให้เทียบ "ราคาสุทธิ vs ตกเฉลี่ย" ของแพ็คเกจเดียวกันไม่ได้เลย ทั้งที่เป็นสองเลขที่ใช้ตัดสินใจ */}
      {/* แถบบน (คำอธิบาย + ปุ่มเพิ่ม) + ตาราง อยู่ในการ์ดใบเดียวกัน — โครงเดียวกับหน้ารายการอื่น */}
      {/* ดีไซน์ v2 (23 พ.ย. 2569): หัว hero + ปุ่มวางบนพื้น · ตารางเป็นการ์ดของตัวเอง (admin-data.css .kd-physio) */}
      <div className="list-card kd-physio">
        <div className="toolbar">
          {/* หัวแบบ hero (ไอคอน + คำเล็ก + ชื่อตัวใหญ่) อยู่ในแถบบนของการ์ด — เข้าชุดกับหน้าแพ็คเกจ Homecare */}
          <div className="page-hero toolbar-note">
            <span className="page-hero-icon" aria-hidden="true"><LineIcon name="activity" /></span>
            <div>
              <h1 className="page-hero-title">กายภาพบำบัด</h1>
              {/* นับจากรายการที่โหลดมาแล้ว — ไม่ได้ขอข้อมูลเพิ่ม */}
              <p className="muted">
                แพ็คเกจตามจำนวนครั้ง · {items.length} แพ็คเกจ
                {items.some((p) => !p.active) && ` (ปิดขาย ${items.filter((p) => !p.active).length})`}
                {' '}· ถ้าแค่หยุดขายชั่วคราว ให้ปิดขายแทนการลบ
              </p>
            </div>
          </div>
          <button className="btn primary toolbar-action" onClick={() => setEditing({ ...BLANK })}><svg className="kd-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>เพิ่มแพ็คเกจ</button>
        </div>
        <div className="table-wrap">
          <table className="table physio-table table-cards">
            <thead>
              <tr>
                {/* รหัสแยกเป็นคอลัมน์ของตัวเอง (ผู้ใช้ขอ 20 พ.ย. 2569) — เดิมเป็นป้ายเล็กเหนือชื่อแพ็คเกจ */}
                <th>รหัส</th>
                <th>แพ็กเกจ</th>
                <th>ราคาเต็ม (บาท)</th>
                <th>ราคาสุทธิ (บาท)</th>
                <th>ตกเฉลี่ย (บาท/ครั้ง)</th>
                <th>ภาษาอังกฤษ (บาท)</th>
                {/* ค่าจ้าง/กำไร = เฉพาะผู้จัดการ — ตัดทั้งคอลัมน์ ไม่ใช่ปล่อยหัวตารางค้างไว้ให้ว่าง */}
                {seePay && <th>ค่าจ้างพนักงาน (บาท)</th>}
                <th>จัดการ</th>
              </tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.physio_package_id} className={p.active ? '' : 'is-inactive'}>
                  <td className={`physio-code${p.code ? '' : ' is-blank'}`} data-label="รหัส">
                    {p.code ? <span className="pkg-code" title="รหัสแพ็คเกจ">{p.code}</span> : <span className="muted">—</span>}
                  </td>
                  <td className="physio-name">
                    {p.name}
                    {!p.active && <span className="badge muted-badge">ปิดขาย</span>}
                    <span className="cell-sub">{detailLine(p)}</span>
                  </td>
                  {/* ขีดฆ่าราคาเต็มเฉพาะตอนมีส่วนลดจริง — ไม่งั้นจะขีดฆ่าเลขเดียวกับราคาสุทธิ ดูสับสน
                      is-blank บอก CSS ว่าช่องนี้ไม่มีเนื้อหาจริง — ในโหมดการ์ดจะถูกซ่อนไปเลย
                      บรรทัด "ราคาเต็ม —" กินที่หนึ่งบรรทัดในการ์ดโดยไม่ได้บอกอะไร */}
                  <td className={`physio-was${p.discount > 0 ? '' : ' is-blank'}`} data-label="ราคาเต็ม">
                    {p.discount > 0 ? <s>{formatBaht(p.original_price)}</s> : <span className="muted">—</span>}
                  </td>
                  <td className="physio-special" data-label="ราคาสุทธิ">
                    {formatBaht(p.special_price)}
                    {p.discount > 0 && (
                      <span className="cell-sub">
                        ลด {p.discount_percent > 0 ? `${p.discount_percent}%` : formatBaht(p.discount)}
                      </span>
                    )}
                  </td>
                  {/* ตกเฉลี่ยต่อครั้ง — server คิดให้จาก ราคาสุทธิ ÷ จำนวนครั้ง (ดู withComputed)
                      ช่องนี้เคยหายไปทั้งที่หัวตารางมีคอลัมน์อยู่ ทำให้ทุกช่องเลื่อนซ้ายหนึ่งช่อง
                      ค่าจ้างพนักงานไปโผล่ใต้หัว "ตกเฉลี่ย" และคอลัมน์ "จัดการ" ว่างเปล่า */}
                  <td className="physio-avg" data-label="ตกเฉลี่ย">
                    {p.avg_per_session == null
                      ? <span className="muted">—</span>
                      : <>{formatBaht(p.avg_per_session)}<span className="cell-sub">ต่อครั้ง</span></>}
                  </td>
                  {/* ค่าภาษาอังกฤษ — บวกเพิ่มเมื่อเคสติ๊ก "ภาษาอังกฤษ" · ว่าง = แพ็คนี้ไม่มีตัวเลือก (โหมดการ์ดซ่อนช่องว่าง) */}
                  <td className={`physio-english${p.english_fee > 0 ? '' : ' is-blank'}`} data-label="ภาษาอังกฤษ">
                    {p.english_fee > 0
                      ? <>+{formatBaht(p.english_fee)}<span className="cell-sub">ต่อแพ็คเกจ</span></>
                      : <span className="muted">—</span>}
                  </td>

                  {/* ช่องที่ยังไม่ตั้งต้องเห็นชัด — ไม่มีค่าจ้าง = เคสสายกายภาพคำนวณค่าตอบแทนให้พนักงานไม่ได้เลย */}
                  {seePay && (
                    <td className="physio-pay" data-label="ค่าจ้างพนักงาน">
                      {p.staff_pay == null ? (
                        <span className="pay-missing">ยังไม่ตั้ง</span>
                      ) : (
                        <>
                          {formatBaht(p.staff_pay)}
                          {p.margin != null && <span className="cell-sub">กำไร {p.margin}%</span>}
                        </>
                      )}
                    </td>
                  )}
                  {/* row-actions = คลาสร่วมของโหมดการ์ด — ปุ่มกินเต็มความกว้างการ์ด กดด้วยนิ้วได้ */}
                  <td className="physio-actions row-actions">
                    <button className="btn tiny" onClick={() => setEditing(p)}>แก้ไข</button>
                    <ConfirmButton
                      className="btn tiny danger-ghost"
                      title={`ลบแพ็คเกจ "${p.name}"?`}
                      detail={'การลบนี้ย้อนกลับไม่ได้ — ถ้าแค่หยุดขายชั่วคราว ให้ติ๊ก "เปิดขาย" ออกแทน'}
                      confirmLabel="ลบแพ็คเกจ"
                      onConfirm={() => remove(p)}
                    >
                      ลบ
                    </ConfirmButton>
                  </td>
                </tr>
              ))}
              {items.length === 0 && (
                <tr>
                  <td colSpan={seePay ? 8 : 7} className="empty">ยังไม่มีแพ็คเกจ — กด "+ เพิ่มแพ็คเกจ" เพื่อเริ่ม</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {editing && (
        <PackageForm
          initial={editing}
          autoCode={nextCodeOf(items)}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </PageRefresh>
  );
}

/** ฟอร์มเพิ่ม/แก้ไข — ปุ่มบันทึกเดียว บันทึกทุกช่องพร้อมกัน */
function PackageForm({ initial, autoCode, onClose, onSaved }) {
  const toast = useToast();
  const seePay = useCanSeeStaffPay();
  const sheetRef = useSheetSwipe(onClose); // จอแคบ: ปัดลงเพื่อปิด
  const isNew = !initial.physio_package_id;
  const [form, setForm] = useState({
    ...BLANK,
    ...initial,
    // ค่า null จาก DB ต้องกลายเป็น '' ไม่งั้น React เตือนเรื่อง controlled input
    duration_months: initial.duration_months ?? '',
    // แพ็คเกจเก่าที่ไม่เคยตั้งราคาเต็ม ให้ถือว่าราคาที่ขายอยู่คือราคาเต็ม (ส่วนลด 0)
    original_price: initial.original_price ?? initial.special_price ?? '',
    discount_percent: initial.discount_percent ?? '',
    discount_amount: initial.discount_amount ?? '',
    staff_pay: initial.staff_pay ?? '',
    english_fee: initial.english_fee ?? '',
    sessions: initial.sessions ?? '',
    note: initial.note ?? '',
    // เพิ่มใหม่ = ใส่เลขรันถัดไปให้เลย (แก้เองได้)
    // || ไม่ใช่ ?? — BLANK.code เป็น '' (ไม่ใช่ null) ถ้าใช้ ?? ช่องจะว่างแล้วเลขรันกลายเป็นแค่ตัวอย่างสีเทา
    code: initial.code || (isNew ? autoCode : ''),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const set = (k, v) => setForm((p) => ({ ...p, [k]: v }));
  const { avg, discount, net, profit } = preview(form);
  const canSave = form.name.trim() && toNum(form.sessions) > 0 && toNum(form.original_price) != null;

  useScrollLock();
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const code = form.code.trim().toUpperCase().replace(/\s+/g, '-');
      const body = {
        // ยังเป็นเลขรันที่ใส่ให้ (หรือว่าง) = ส่งว่าง ให้ server รันเลขล่าสุดตอนบันทึก
        // ระหว่างเปิดฟอร์มมีคนเพิ่มแพ็คอื่นไปก่อน เลขจะไม่ชนกัน
        code: isNew && code === autoCode ? '' : code,
        name: form.name.trim(),
        sessions: toNum(form.sessions),
        duration_months: toNum(form.duration_months),
        original_price: toNum(form.original_price),
        discount_percent: toNum(form.discount_percent),
        discount_amount: toNum(form.discount_amount),
        // server คิดราคาสุทธิเองจาก (ราคาเต็ม − ส่วนลด) — ส่งไปด้วยเพื่อให้ schema เดิมผ่าน
        special_price: net,
        // ไม่ใช่ผู้จัดการ = ไม่ส่งคีย์นี้ (ไม่ใช่ส่ง null) — updatePackage แตะเฉพาะคอลัมน์ที่ส่งมา ค่าจ้างเดิมจึงอยู่ครบ
        ...(seePay ? { staff_pay: toNum(form.staff_pay) } : null),
        english_fee: toNum(form.english_fee),
        active: form.active,
        note: form.note.trim() || null,
      };
      if (isNew) await api.createPhysioPackage(body);
      else {
        const saved = await api.updatePhysioPackage(initial.physio_package_id, body);
        const note = priceRefreshText(saved?.refreshed);
        if (note) toast(note);
      }
      onSaved();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" ref={sheetRef} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <div>
            <h2>{isNew ? 'เพิ่มแพ็คเกจกายภาพบำบัด' : 'แก้ไขแพ็คเกจ'}</h2>
          </div>
          <button className="modal-close" onClick={onClose} aria-label="ปิด">×</button>
        </header>

        <div className="modal-body">
          {error && <p className="error">{error}</p>}

          {/* ดีไซน์ v2: กริดหกส่วน — รหัส 1/3 + ชื่อ 2/3 · ครั้ง/เดือน ครึ่งต่อครึ่ง · ราคาเต็ม/ส่วนลด สามช่อง (คลาส pf-* ใน admin-data.css) */}
          <div className="grid cols-2 kd-physio-grid">
            {/* รหัสแพ็คเกจ (20 พ.ย. 2569) — ป้ายให้คนอ้างอิง เคสยังผูกกับแพ็คเดิมแม้เปลี่ยนรหัส */}
            <label className="span-2 pf-code">รหัสแพ็คเกจ
              <input
                className="pkg-code-input" maxLength={20} spellCheck={false} autoCapitalize="characters"
                title="ใช้ได้ A-Z, 0-9 และ - · ห้ามซ้ำกับแพ็คอื่น (รวมแพ็ค Homecare)"
                value={form.code}
                placeholder={isNew ? autoCode : undefined} /* ไม่มีตัวจางอธิบาย (ผู้ใช้ขอ 9 ธ.ค. 2569) — กติการหัสอยู่ใน title */
                onChange={(e) => set('code', e.target.value.toUpperCase())}
              />
            </label>
            <label className="span-2 pf-name"><span className="kd-label">ชื่อแพ็กเกจ <span className="kd-req">*</span></span>
              <input
                value={form.name}
                placeholder="เช่น ทดลองครั้งแรก / แพ็ค 10 ครั้ง"
                onChange={(e) => set('name', e.target.value)}
              />
            </label>

            <label className="pf-half"><span className="kd-label">จำนวนครั้ง <span className="kd-req">*</span></span>
              <input
                type="number" min="1" step="1" value={form.sessions}
                onChange={(e) => set('sessions', e.target.value)}
              />
            </label>
            <label className="pf-half">ระยะเวลา (เดือน)
              <input
                type="number" min="1" step="1" value={form.duration_months}
                placeholder="ไม่มีกำหนด"
                onChange={(e) => set('duration_months', e.target.value)}
              />
            </label>

            <hr className="pf-sep" aria-hidden="true" />
            <label className="span-2 pf-third"><span className="kd-label">ราคาเต็ม (บาท) <span className="kd-req">*</span></span>
              <input
                type="number" min="0" step="100" value={form.original_price}
                onChange={(e) => set('original_price', e.target.value)}
              />
            </label>

            {/* กรอกส่วนลดอย่างใดอย่างหนึ่ง — กรอก % ไว้จะใช้ % ก่อน */}
            <label className="pf-third">ส่วนลด (%)
              <input
                type="number" min="0" max="100" step="1" value={form.discount_percent}
                placeholder="เช่น 15"
                onChange={(e) => set('discount_percent', e.target.value)}
              />
            </label>
            <label className="pf-third">ส่วนลด (บาท)
              <input
                type="number" min="0" step="100" value={form.discount_amount}
                placeholder="ใช้เมื่อไม่ได้กรอก %"
                disabled={toNum(form.discount_percent) > 0}
                onChange={(e) => set('discount_amount', e.target.value)}
              />
            </label>

            {/* ค่าจ้างพนักงานต่อแพ็คเกจ — เคสคัดลอกไปใช้เป็นยอดที่พนักงานได้รับเมื่อปิดเคส
                ไม่กรอก = เคสสายกายภาพจะคำนวณค่าตอบแทนให้พนักงานไม่ได้
                เห็น/แก้ได้เฉพาะผู้จัดการ · คนอื่นแก้ชื่อ-ราคา-ส่วนลดได้ตามปกติ ค่าจ้างเดิมไม่ถูกแตะ */}
            {seePay && (
              <label className="pf-half">ค่าจ้างพนักงาน (บาท)
                <input
                  type="number" min="0" step="100" value={form.staff_pay}
                  placeholder="ยอดที่พนักงานได้รับต่อแพ็คเกจนี้"
                  onChange={(e) => set('staff_pay', e.target.value)}
                />
              </label>
            )}
            {/* ค่าภาษาอังกฤษ (ผู้ใช้ขอ 6 พ.ย. 2569) — แบบเดียวกับ Homecare: หน้าเปิดเคสมีกล่องติ๊ก "ภาษาอังกฤษ"
                ติ๊กแล้วบวกยอดนี้เข้าค่าบริการ · ว่าง = แพ็คนี้ไม่มีตัวเลือก ไม่โชว์กล่องติ๊ก
                ผู้ไม่เห็นค่าจ้าง = ช่องนี้กินเต็มแถวแทน */}
            <label className={seePay ? 'pf-half' : 'span-2 pf-full'}>ค่าภาษาอังกฤษ (บาท)
              <input
                type="number" min="0" step="100" value={form.english_fee}
                placeholder="ว่าง = ไม่มีตัวเลือกนี้"
                onChange={(e) => set('english_fee', e.target.value)}
              />
            </label>

            {/* ยืนยันตัวเลขให้เห็นก่อนกดบันทึก — ตกเฉลี่ยคือคอลัมน์ที่ลูกค้าใช้เทียบความคุ้ม */}
            <div className="physio-preview span-2">
              <div>
                <span className="field-label">ส่วนลด</span>
                <strong>{discount > 0 ? formatBaht(discount) : '—'}</strong>
              </div>
              <div>
                <span className="field-label">ราคาสุทธิ (คำนวณให้)</span>
                <strong className="net-price">{net != null ? formatBaht(net) : '—'}</strong>
              </div>
              <div>
                <span className="field-label">ตกเฉลี่ย</span>
                <strong>{avg != null ? `${formatBaht(avg)} / ครั้ง` : '—'}</strong>
              </div>
              {seePay && (
                <div>
                  <span className="field-label">กำไรที่บริษัทได้</span>
                  <strong>{profit != null ? formatBaht(profit) : '—'}</strong>
                </div>
              )}
            </div>

            <label className="span-2 pf-full">หมายเหตุ
              <textarea rows={2} value={form.note} onChange={(e) => set('note', e.target.value)} />
            </label>

            <label className="checkbox-row">
              <input type="checkbox" checked={form.active} onChange={(e) => set('active', e.target.checked)} />
              เปิดขายอยู่ (ติ๊กออก = ซ่อนจากรายการขาย แต่ยังเก็บราคาไว้)
            </label>
          </div>
        </div>

        <footer className="modal-foot">
          <button className="btn" disabled={busy} onClick={onClose}>ยกเลิก</button>
          <button className="btn primary" disabled={busy || !canSave} onClick={save}>
            {busy ? 'กำลังบันทึก…' : 'บันทึก'}
          </button>
        </footer>
      </div>
    </div>
  );
}
