import LineIcon from './LineIcon.jsx';

/**
 * ช่องวันที่แบบไทย — แสดง วว/ดด/ปปปป (ปี พ.ศ.) ทุกเครื่อง (ผู้ใช้ขอ 9 ธ.ค. 2569 "แก้ทั้งโปรเจค")
 *
 * ทำไมไม่ใช้ <input type="date"> ตรง ๆ: รูปแบบที่มันแสดงมาจากภาษาของเบราว์เซอร์/เครื่อง ไม่ใช่ของหน้าเว็บ
 * เครื่องที่ตั้งเป็นอังกฤษ (สหรัฐฯ) ขึ้น ดด/วว/ปปปป ค.ศ. — 12/09/2026 อ่านเป็น 12 ก.ย. ได้ทั้งที่จริงคือ 9 ธ.ค.
 *
 * วิธี: หน้าตาเป็นช่องข้อความ (อ่านอย่างเดียว) ที่เราเขียนวันที่เอง · ซ้อนช่องวันที่ของเบราว์เซอร์ไว้ด้านบนแบบโปร่งใส
 * กดตรงไหนของช่องก็เปิดปฏิทินของเครื่องตามเดิม (มือถือได้วงล้อเลือกวันแบบเดิม) · ค่ายังเป็น 'YYYY-MM-DD' ค.ศ.
 * เหมือนเดิมทุกตัวอักษร — onChange ได้ event ของช่องวันที่จริง ฟอร์มเดิมทุกตัวใช้ต่อได้โดยไม่ต้องแก้
 *
 * props ทั้งหมด (value · onChange · min · max · name · disabled · required · aria-* · title · onFocus ...)
 * ส่งต่อให้ช่องวันที่จริง · className ใส่ที่กรอบนอก
 */
const pad = (n) => String(n).padStart(2, '0');

/** 'YYYY-MM-DD' (ค.ศ.) → 'วว/ดด/ปปปป' (พ.ศ.) · ค่าว่าง/ไม่ครบ = '' */
export function thaiDateText(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? ''));
  if (!m) return '';
  return `${pad(Number(m[3]))}/${pad(Number(m[2]))}/${Number(m[1]) + 543}`;
}

export default function DateInput({ className = '', value, onClick, placeholder = 'วว/ดด/ปปปป', ...rest }) {
  const text = thaiDateText(value);
  return (
    <span className={`date-th ${text ? '' : 'is-empty'} ${rest.disabled ? 'is-disabled' : ''} ${className}`.trim()}>
      {/* ช่องจริงมาก่อน — <label> รอบนอกจับคู่กับช่องแรกที่กรอกได้ กดชื่อช่องแล้วจึงโฟกัสช่องวันที่ ไม่ใช่ช่องแสดงผล */}
      <input
        type="date"
        className="date-th-native"
        value={value ?? ''}
        onClick={(e) => {
          // จอคอม: เปิดปฏิทินได้ทั้งช่อง ไม่ต้องเล็งไอคอนเล็ก ๆ ของเบราว์เซอร์
          try { e.currentTarget.showPicker?.(); } catch { /* เบราว์เซอร์ไม่ให้เปิดเอง */ }
          onClick?.(e);
        }}
        {...rest}
      />
      <input
        className="date-th-face"
        type="text"
        value={text}
        placeholder={placeholder}
        readOnly
        tabIndex={-1}
        aria-hidden="true"
        disabled={rest.disabled}
      />
      <LineIcon name="calendar" className="date-th-ico" />
    </span>
  );
}
