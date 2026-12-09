import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, Link } from 'react-router-dom';
import { api } from '../api.js';
import { useToast } from '../toast.jsx';
import { useAuth } from '../auth.jsx';
import CertificateSection from '../components/CertificateSection.jsx';
import PortfolioSection from '../components/PortfolioSection.jsx';
import PhotoField from '../components/PhotoField.jsx';
import EmployeeCodeField from '../components/EmployeeCodeField.jsx';
import { EMPLOYEE_CODE_RE } from '../lib/employeeCode.js';
import { POSITION_LABELS, EMPLOYMENT_TYPE_LABELS, STATUS_LABELS, GENDER_LABELS } from '../labels.js';
import { formatPhoneInput } from '../lib/phone.js';
import SearchSelect from '../components/SearchSelect.jsx';
import { useConfirm, LEAVE_UNSAVED } from '../components/ConfirmDialog.jsx';
import DateInput from '../components/DateInput.jsx';

const BLANK = {
  // รหัสที่กรอกเอง (add-on) — ว่าง = ให้ระบบออกรหัส / ตอนแก้ = ไม่เปลี่ยนรหัส
  employee_id: '',
  first_name: '', last_name: '', first_name_en: '', last_name_en: '',
  nickname: '', national_id: '', phone: '', email: '',
  gender: '', birth_date: '', address: '', education: '',
  position: 'caregiver', employment_type: 'fulltime', status: 'active',
  hire_date: '',
  emergency_contact_name: '', emergency_contact_phone: '', note: '',
};

/** ช่องว่างในฟอร์มต้องส่งเป็น null ไม่ใช่ "" — ไม่งั้นจะไม่ผ่าน validation ของ email/date/national_id */
function toPayload(form) {
  const payload = {};
  for (const [key, value] of Object.entries(form)) payload[key] = value === '' ? null : value;
  return payload;
}

export default function EmployeeFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const ask = useConfirm();
  const toast = useToast();
  const { user } = useAuth();
  const isEdit = Boolean(id);

  const [form, setForm] = useState(BLANK);
  // สภาพรูปที่อยู่ใน DB ตอนนี้ — แยกจาก form เพราะรูปไม่ได้ถูกส่งไปกับ JSON ของพนักงาน (ไปคนละเส้น)
  const [savedPhoto, setSavedPhoto] = useState(null);
  const [error, setError] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const certificates = useRef(null); // ส่วนใบรับรอง — สั่งบันทึกใบที่รออยู่ตอนกดปุ่มบันทึก
  const portfolio = useRef(null); // ส่วนผลงาน — เช่นเดียวกัน
  const photo = useRef(null); // รูปพนักงาน — เช่นเดียวกัน
  const formEl = useRef(null);
  /* รหัสของพนักงานที่ "สร้างสำเร็จไปแล้ว" ในการกดบันทึกครั้งก่อน
     ขั้นตอนหลังจากนั้น (รูป/ใบรับรอง/ผลงาน) ล้มได้เอง เช่น ไฟล์ใหญ่เกินหรือเน็ตหลุด
     ถ้าไม่จำรหัสไว้ การกด "บันทึก" ซ้ำเพื่อลองใหม่จะสร้างพนักงานคนใหม่ขึ้นมาอีกคน
     แล้วได้คนซ้ำสองแถวโดยที่คนกดไม่รู้ตัว (ของเดิมเป็นแบบนี้) */
  const createdId = useRef(null);
  // รหัสผ่านชั่วคราวที่ server สุ่มให้ — เห็นได้ครั้งเดียวตอนนี้เท่านั้น ฐานข้อมูลเก็บแต่ hash
  const [tempPassword, setTempPassword] = useState(null);

  // ค่าตั้งต้นไว้เทียบว่าผู้ใช้แก้อะไรไปแล้วบ้าง (ใช้เตือนก่อนออกจากหน้า)
  const initial = useRef(JSON.stringify(BLANK));

  useEffect(() => {
    if (!isEdit) return;
    api.getEmployee(id).then((emp) => {
      // แปลง null จาก DB กลับเป็น "" เพื่อไม่ให้ input กลายเป็น uncontrolled
      const filled = { ...BLANK };
      for (const key of Object.keys(BLANK)) filled[key] = emp[key] ?? '';
      filled.employee_id = ''; // รหัสปัจจุบันโชว์ในช่องรหัสอยู่แล้ว — ช่องนี้เก็บเฉพาะรหัสใหม่ที่จะเปลี่ยน
      setForm(filled);
      initial.current = JSON.stringify(filled);
      setSavedPhoto({ has_photo: emp.has_photo, updated_at: emp.updated_at });
    }).catch((err) => setError(err.message));
  }, [id, isEdit]);

  /** มีอะไรที่กรอก/เลือกไว้แล้วแต่ยังไม่ได้บันทึกไหม — รวมรูป ใบรับรอง และผลงานที่ยังค้างในคิวด้วย */
  const isDirty = () =>
    JSON.stringify(form) !== initial.current ||
    Boolean(photo.current?.dirty?.()) ||
    Boolean(certificates.current?.dirty?.()) ||
    Boolean(portfolio.current?.dirty?.());

  /*
   * ปิดแท็บ/กดรีเฟรชทั้งที่ยังกรอกค้าง — ให้เบราว์เซอร์ถามก่อน
   * ฟอร์มนี้มี 20 กว่าช่อง เสียไปทั้งหมดเพราะเผลอกดปุ่มเดียวเป็นความเสียหายที่กู้คืนไม่ได้
   * (เบราว์เซอร์บังคับใช้ข้อความมาตรฐานของตัวเอง กำหนดเองไม่ได้)
   */
  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (saving || !isDirty()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  });

  const field = (key) => ({
    value: key.endsWith('phone') ? formatPhoneInput(form[key]) : form[key],
    'aria-invalid': fieldErrors[key] ? true : undefined,
    onChange: (e) => {
      setForm((prev) => ({ ...prev, [key]: key.endsWith('phone') ? formatPhoneInput(e.target.value) : e.target.value }));
      // แก้ช่องที่เพิ่งโดนทักแล้ว ข้อความเตือนควรหายไปทันที ไม่ใช่ค้างจนกว่าจะกดบันทึกอีกรอบ
      setFieldErrors((prev) => (prev[key] ? { ...prev, [key]: undefined } : prev));
    },
  });

  /** ข้อความเตือนใต้ช่อง — มาจาก details ของ zod ที่ server ส่งกลับมา */
  const fieldError = (key) =>
    fieldErrors[key] ? <span className="field-error">{fieldErrors[key]}</span> : null;

  /** ออกจากหน้าโดยยังไม่บันทึก — ถามก่อน */
  const confirmLeave = async (e) => {
    if (!isDirty()) return;
    // ถามด้วยกล่องของระบบ (ไม่ใช่ confirm ของเบราว์เซอร์) — กันการเปลี่ยนหน้าไว้ก่อน ตอบ "ออก" ค่อยพาไปเอง
    e.preventDefault();
    const to = e.currentTarget.getAttribute('href');
    if (await ask(LEAVE_UNSAVED)) {
      navigate(to);
    }
  };

  /** ปุ่มบันทึกอันเดียว: บันทึกข้อมูลพนักงานก่อน แล้วค่อยเอาใบรับรองที่รออยู่ไปผูกกับรหัสพนักงาน */
  async function handleSubmit(e) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setFieldErrors({});
    try {
      const payload = toPayload(form);

      /* รหัสที่กรอกเอง: ไม่กรอก = ระบบออกให้ (เพิ่มใหม่) / ไม่เปลี่ยน (แก้ไข)
         กรอกแล้วรูปแบบผิด = ทักก่อนยิง (ซ้ำกับคนอื่น server ตอบ 409 พร้อมชื่อเจ้าของรหัสมาเอง) */
      if (!payload.employee_id || (isEdit && payload.employee_id === id)) {
        delete payload.employee_id;
      } else if (!EMPLOYEE_CODE_RE.test(payload.employee_id)) {
        setFieldErrors({ employee_id: 'รหัสพนักงานต้องเป็น A + ตัวเลข 7 หลัก (เช่น A6901059)' });
        formEl.current?.querySelector('[name="employee_id"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        setSaving(false);
        return;
      }
      // ครั้งก่อนสร้างคนไว้แล้วแต่ขั้นแนบไฟล์ล้ม — รอบนี้ต้อง "แก้คนเดิม" ไม่ใช่สร้างใหม่
      const existingId = isEdit ? id : createdId.current;
      const saved = existingId
        ? await api.updateEmployee(existingId, payload)
        : await api.createEmployee(payload);
      if (!isEdit) createdId.current = saved.employee_id;

      // พนักงานใหม่เพิ่งได้รหัสตรงนี้ รูป/ใบรับรอง/ผลงานจึงต้องบันทึกหลังพนักงานเสมอ
      await photo.current?.save(saved.employee_id);
      await certificates.current?.save(saved.employee_id);
      await portfolio.current?.save(saved.employee_id);

      // ล้างสถานะ "ยังไม่บันทึก" ก่อนเปลี่ยนหน้า ไม่งั้น beforeunload จะเตือนทั้งที่บันทึกสำเร็จแล้ว
      initial.current = JSON.stringify(form);
      toast(isEdit ? 'บันทึกการแก้ไขแล้ว' : `เพิ่มพนักงาน ${saved.employee_id} แล้ว`);

      /* รหัสผ่านชั่วคราวอ่านย้อนหลังไม่ได้ — ต้องหยุดให้คนกดจดก่อน ไม่ใช่เด้งหน้าไปเลย
         (toast หายเองใน 3 วินาที ซึ่งไม่พอสำหรับของที่ถ้าพลาดแล้วต้องรีเซ็ตรหัสใหม่ทั้งรอบ) */
      if (saved.temp_password) {
        setTempPassword({ id: saved.employee_id, password: saved.temp_password });
        setSaving(false);
        return;
      }
      navigate(`/employees/${saved.employee_id}`);
    } catch (err) {
      setError(err.message);

      // zod บอกมาเป็นรายช่อง — เอาไปแปะใต้ช่องที่ผิด แล้วเลื่อนไปหาช่องแรกให้เลย
      if (err.fields) {
        setFieldErrors(Object.fromEntries(err.fields.map((f) => [f.field, f.message])));
        const first = err.fields[0]?.field;
        formEl.current?.querySelector(`[name="${first}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      setSaving(false);
    }
  }

  return (
    <>
      <header className="page-head ad-head ad-head-form">
        <div>
          <p className="ad-crumb" aria-hidden="true"><b>พนักงาน</b><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>{isEdit ? 'แก้ไขข้อมูล' : 'เพิ่มใหม่'}</p>
          <h1>{isEdit ? `แก้ไขข้อมูล ${id}` : 'เพิ่มพนักงานใหม่'}</h1>
          {!isEdit && <p className="muted">กรอกแค่ชื่อกับตำแหน่งก็บันทึกได้ — ที่เหลือมาเติมทีหลังได้</p>}
        </div>
        {/* ไม่มีปุ่มยกเลิกตรงนี้ — แถบล่างเป็น sticky ติดขอบจอตลอด ปุ่มยกเลิกที่นั่นกดถึงได้เสมอ */}
      </header>

      {error && <pre className="error">{error}</pre>}

      {tempPassword && (
        <section className="card temp-password">
          <h2>เพิ่มพนักงาน {tempPassword.id} แล้ว</h2>
          <p>
            รหัสผ่านชั่วคราวสำหรับเข้าสู่ระบบครั้งแรก — ผู้จัดการ Admin HC และ HR
            ดูได้ในประวัติพนักงานจนกว่าเจ้าตัวจะเปลี่ยนรหัสผ่าน
          </p>
          <p className="temp-password-value mono">{tempPassword.password}</p>
          <p className="muted">
            เจ้าตัวจะถูกบังคับให้ตั้งรหัสใหม่ก่อนใช้งานระบบ (ทั้งหน้าเว็บและ API)
          </p>
          <div className="quick-edit-actions">
            <button
              className="btn"
              type="button"
              onClick={() => navigator.clipboard?.writeText(tempPassword.password).then(
                () => toast('คัดลอกรหัสแล้ว'),
                () => toast('คัดลอกไม่สำเร็จ — จดด้วยมือแทน'),
              )}
            >
              คัดลอกรหัส
            </button>
            <button
              className="btn primary"
              type="button"
              onClick={() => navigate(`/employees/${tempPassword.id}`)}
            >
              จดแล้ว ไปที่หน้าพนักงาน
            </button>
          </div>
        </section>
      )}

      {/* ดีไซน์ v2 (23 พ.ย. 2569): เพิ่มใหม่ = สองคอลัมน์ (ซ้าย ช่องที่ต้องกรอก + หมายเหตุรหัสผ่าน · ขวา ข้อมูลเพิ่มเติมแบบพับ)
          แก้ไข = เรียงลงคอลัมน์เดียวเหมือนเดิม — โครงฟอร์ม/ช่อง/ชื่อช่องเดิมทั้งหมด */}
      <form className={`form ad-form${isEdit ? ' is-edit' : ''}`} ref={formEl} onSubmit={handleSubmit}>
        <div className="ad-form-main">
        <section className="card ad-card">
        {/* สามช่องที่ระบบบังคับจริงๆ อยู่บนสุดและเปิดค้างไว้เสมอ — เพิ่มคนใหม่จึงจบได้ในหน้าจอเดียว */}
        <h2>ข้อมูลที่ต้องกรอก</h2>
        <p className="ad-card-sub">ชื่อ นามสกุล และตำแหน่ง — แค่นี้ก็บันทึกได้</p>
        <div className="grid">
          <label><span className="ad-label">ชื่อ (ไทย) <span className="ad-req">*</span></span>
            <input required name="first_name" {...field('first_name')} />
            {fieldError('first_name')}
          </label>
          <label><span className="ad-label">นามสกุล (ไทย) <span className="ad-req">*</span></span>
            <input required name="last_name" {...field('last_name')} />
            {fieldError('last_name')}
          </label>
          <label>ชื่อเล่น
            <input name="nickname" {...field('nickname')} />
            {fieldError('nickname')}
          </label>
          {/* รหัสพนักงานคู่กับตำแหน่งเสมอ — ขึ้นแถวใหม่ที่คอลัมน์แรก (employee-code ใน index.css)
              จึงอยู่ระนาบเดียวกันทั้งกริดสามคอลัมน์และสองคอลัมน์ */}
          <EmployeeCodeField
            currentId={isEdit ? id : null}
            value={form.employee_id}
            error={fieldErrors.employee_id}
            onChange={(code) => {
              setForm((prev) => ({ ...prev, employee_id: code }));
              setFieldErrors((prev) => (prev.employee_id ? { ...prev, employee_id: undefined } : prev));
            }}
          />
          <label><span className="ad-label">ตำแหน่ง <span className="ad-req">*</span></span>
            <SearchSelect required name="position" {...field('position')}>
              {/* Super Admin ตั้งได้เฉพาะ Super Admin (server กันอีกชั้น) — คนอื่นไม่เห็นตัวเลือกนี้ เว้นแต่แฟ้มนี้เป็น Super Admin อยู่แล้ว */}
              {Object.entries(POSITION_LABELS)
                .filter(([v]) => v !== 'super_admin' || user?.position === 'super_admin' || form.position === 'super_admin')
                .filter(([v]) => v !== 'partner_lead') // หัวหน้าพาร์ทเนอร์สร้างที่ตั้งค่าระบบ › พาร์ทเนอร์
                .map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </SearchSelect>
            {fieldError('position')}
          </label>
          <label>เบอร์โทร
            <input name="phone" inputMode="tel" {...field('phone')} />
            {fieldError('phone')}
          </label>
          <label>สถานะ
            <SearchSelect name="status" {...field('status')}>
              {Object.entries(STATUS_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </SearchSelect>
            {fieldError('status')}
          </label>
        </div>
        </section>
        {/* บอกล่วงหน้าว่าหลังบันทึกจะได้อะไร (ตรงกับกล่องรหัสผ่านชั่วคราวที่โผล่หลังบันทึก) — ข้อความเฉยๆ ไม่มีการทำงาน */}
        {!isEdit && (
          <div className="ad-note">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
            <div>
              <strong>หลังบันทึก จะได้รหัสผ่านชั่วคราว</strong>
              <p>ใช้เข้าสู่ระบบครั้งแรก — ผู้จัดการ Admin HC และ HR ดูได้ในประวัติพนักงานจนกว่าเจ้าตัวจะเปลี่ยนรหัสผ่าน เจ้าตัวจะถูกบังคับให้ตั้งรหัสใหม่ก่อนใช้งานระบบ</p>
            </div>
          </div>
        )}
        </div>

        <section className="card ad-card ad-form-more">
        <h2>ข้อมูลเพิ่มเติม</h2>
        <p className="ad-card-sub">ไม่บังคับ · กดหัวข้อเพื่อเปิดกรอก เติมทีหลังได้</p>
        {/* ที่เหลือพับไว้ — ตอนเพิ่มคนใหม่ไม่ต้องเจอทั้ง 20 ช่องพร้อมกัน
            ตอนแก้ไขเปิดค้างไว้หมด เพราะคนที่เข้ามาแก้มักรู้อยู่แล้วว่าจะแก้ช่องไหน */}
        <details className="form-section" open={isEdit}>
          <summary><span className="ad-sum"><b>ข้อมูลส่วนตัวเพิ่มเติม</b><span className="ad-sum-hint">ชื่อ-นามสกุล (อังกฤษ) · เลขบัตรประชาชน · เพศ · วันเกิด · อีเมล · ที่อยู่ · ประวัติการศึกษา</span></span><span className="ad-sum-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg></span></summary>
          <div className="grid">
            <label>ชื่อ (อังกฤษ)
              <input name="first_name_en" placeholder="Phupha" {...field('first_name_en')} />
              {fieldError('first_name_en')}
            </label>
            <label>นามสกุล (อังกฤษ)
              <input name="last_name_en" placeholder="Chunyong" {...field('last_name_en')} />
              {fieldError('last_name_en')}
            </label>
            <label>เลขบัตรประชาชน
              <input name="national_id" maxLength={13} inputMode="numeric" placeholder="13 หลัก" {...field('national_id')} />
              {fieldError('national_id')}
            </label>
            <label>เพศ
              <SearchSelect name="gender" {...field('gender')}>
                <option value="">— ไม่ระบุ —</option>
                {Object.entries(GENDER_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </SearchSelect>
            </label>
            <label>วันเกิด
              <DateInput name="birth_date" {...field('birth_date')} />
              {fieldError('birth_date')}
            </label>
            <label>อีเมล
              <input type="email" name="email" {...field('email')} />
              {fieldError('email')}
            </label>
            <label className="span-2">ที่อยู่<textarea rows={2} name="address" {...field('address')} /></label>
            <label className="span-2">ประวัติการศึกษา
              <textarea
                rows={3}
                name="education"
                placeholder="เช่น ปวส. การดูแลผู้สูงอายุ · วิทยาลัยอาชีวศึกษา · จบปี 2562&#10;ป.ตรี พยาบาลศาสตร์ · มหาวิทยาลัยมหิดล · จบปี 2565"
                {...field('education')}
              />
            </label>
          </div>
        </details>

        <details className="form-section" open={isEdit}>
          <summary><span className="ad-sum"><b>ข้อมูลการจ้างงาน</b><span className="ad-sum-hint">ประเภทการจ้าง · วันเริ่มงาน</span></span><span className="ad-sum-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg></span></summary>
          <div className="grid">
            <label>ประเภทการจ้าง
              <SearchSelect name="employment_type" {...field('employment_type')}>
                {Object.entries(EMPLOYMENT_TYPE_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </SearchSelect>
            </label>
            <label>วันเริ่มงาน
              <DateInput name="hire_date" {...field('hire_date')} />
              {fieldError('hire_date')}
            </label>
          </div>
        </details>

        <details className="form-section" open={isEdit}>
          <summary><span className="ad-sum"><b>ผู้ติดต่อฉุกเฉิน &amp; หมายเหตุ</b><span className="ad-sum-hint">ชื่อผู้ติดต่อ · เบอร์โทร · หมายเหตุ</span></span><span className="ad-sum-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg></span></summary>
          <div className="grid">
            <label>ชื่อผู้ติดต่อ<input name="emergency_contact_name" {...field('emergency_contact_name')} /></label>
            <label>เบอร์โทร<input name="emergency_contact_phone" inputMode="tel" {...field('emergency_contact_phone')} /></label>
            <label className="span-2">หมายเหตุ<textarea rows={2} name="note" {...field('note')} /></label>
          </div>
        </details>

        {/* อยู่ในการ์ดและฟอร์มเดียวกัน — ใช้ปุ่มบันทึกร่วมกันด้านล่าง
            (ยังคงอยู่ใน DOM แม้ยังไม่กางออก ref จึงเรียก save() ได้ตามปกติ) */}
        <details className="form-section" open={isEdit}>
          <summary><span className="ad-sum"><b>รูป · ใบรับรอง · ผลงาน</b><span className="ad-sum-hint">รูปพนักงาน · ใบรับรอง · ผลงาน</span></span><span className="ad-sum-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg></span></summary>
          <h3 className="form-sub">รูปพนักงาน</h3>
          <PhotoField ref={photo} employeeId={id ?? null} saved={savedPhoto} />
          <CertificateSection ref={certificates} employeeId={id ?? null} />
          <PortfolioSection ref={portfolio} employeeId={id ?? null} />
        </details>
        </section>

        {/* ติดขอบล่างจอ — แก้คำเดียวก็ไม่ต้องเลื่อนผ่านใบรับรองกับผลงานไปกดปุ่ม */}
        <div className="form-actions sticky">
          {/* ดีไซน์ v2: คำบอกช่องบังคับชิดซ้าย · ปุ่มชิดขวา (ยกเลิก → บันทึก เรียงด้วย CSS order) */}
          <span className="ad-req-hint"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>ช่องที่มี <b>*</b> ต้องกรอก</span>
          <button className="btn primary" type="submit" disabled={saving}>
            {saving ? 'กำลังบันทึก…' : isEdit ? 'บันทึกการแก้ไข' : 'บันทึกพนักงานใหม่'}
          </button>
          <Link className="btn" to={isEdit ? `/employees/${id}` : '/employees'} onClick={confirmLeave}>ยกเลิก</Link>
        </div>
      </form>
    </>
  );
}
