import type { Namespace } from './index'

// 'quick' namespace (owner W1, lazy) — Judge Quick Access grid + "Switch role" menu. Keys used as t('quick.<key>').
// Tile names / hints live with the tiles (src/lib/demoAccounts.ts) so the menu never shows raw keys.
const en = {
  title: 'Judges: try any role',
  hint: 'One tap signs you in. No password, no sign-up.',
  note: 'Demo accounts with demo data. Seeded responders are demo units, not real government services.',
  opening: 'Opening…',
  current: 'You',
  switchRole: 'Switch role',
  switchShort: 'Role',
  switchHint: 'You are using a demo account. Pick another role. Only this phone changes; other judges stay signed in.',
  switchNote: 'The app reloads as the new role.',
}

const ur: Record<keyof typeof en, string> = {
  title: 'ججز: کوئی بھی کردار آزمائیں',
  hint: 'ایک ٹیپ سے سائن ان۔ نہ پاس ورڈ، نہ اکاؤنٹ بنانا۔',
  note: 'ڈیمو اکاؤنٹس اور ڈیمو ڈیٹا۔ یہ ادارے ڈیمو ہیں، اصل سرکاری سروس نہیں۔',
  opening: 'کھل رہا ہے…',
  current: 'آپ',
  switchRole: 'کردار بدلیں',
  switchShort: 'کردار',
  switchHint: 'آپ ڈیمو اکاؤنٹ استعمال کر رہے ہیں۔ کوئی اور کردار چنیں۔ صرف یہ فون بدلے گا، باقی ججز سائن ان رہیں گے۔',
  switchNote: 'ایپ نئے کردار کے ساتھ دوبارہ کھلے گی۔',
}

export default { en, ur } satisfies Namespace
