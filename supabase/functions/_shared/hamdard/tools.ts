// Hamdard tool definitions for the OpenAI Realtime session (docs/CONTRACT-PUKAAR.md §5.3). Owner: W4.
// Every property is listed in `required`; nullable values use ["type","null"]. The browser routes each function call
// to the hamdard-tools Edge Function (confirm_location / trigger_sos run on the client first).
import { BLOOD_GROUP_KEYS, PLAYBOOK_KEYS, type ToolName } from '../contract.ts'

export const TOOL_NAMES: ToolName[] = [
  'start_report', 'set_attribute', 'geocode_place', 'confirm_location', 'submit_report',
  'trigger_sos', 'request_blood', 'find_medicine', 'get_report_status',
]

export function isToolName(v: unknown): v is ToolName {
  return typeof v === 'string' && (TOOL_NAMES as string[]).includes(v)
}

interface FunctionTool {
  type: 'function'
  name: ToolName
  description: string
  parameters: Record<string, unknown>
}

const obj = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
})

export const REALTIME_TOOLS: FunctionTool[] = [
  {
    type: 'function',
    name: 'start_report',
    description: 'Start (or update) the report as soon as you understand what happened. Call it BEFORE asking anything in an ' +
      'emergency: it alerts responders at once when the case is critical. Returns the next question to ask and what to say.',
    parameters: obj({
      category: { type: 'string', enum: [...PLAYBOOK_KEYS, 'unknown'], description: 'crime / harassment = safety; blood request = blood; medicine search = medicine; personal danger = sos' },
      summary: { type: 'string', description: "the user's own words, at most 30 words" },
      urgency_hint: { type: 'string', enum: ['low', 'medium', 'high', 'critical', 'unknown'] },
      language: { type: 'string', enum: ['ur', 'en', 'roman'] },
    }),
  },
  {
    type: 'function',
    name: 'set_attribute',
    description: 'Save one fact the user said (call once per fact). Use the playbook key when it fits (servings, safe_for, ' +
      'injured_count, conscious, heavy_bleeding, vehicles_count, people_trapped, spreading, ...) or a new snake_case key. ' +
      'Value as said; "pata nahi" = "unknown"; yes/no as "yes"/"no"; numbers as digits.',
    parameters: obj({
      key: { type: 'string' },
      value: { type: 'string' },
      unit: { type: ['string', 'null'], description: 'persons | households | units | packs | null' },
      label_en: { type: ['string', 'null'] },
      label_ur: { type: ['string', 'null'] },
      confidence: { type: ['number', 'null'] },
    }),
  },
  {
    type: 'function',
    name: 'geocode_place',
    description: 'Find a place the user named. Then call confirm_location with the result.',
    parameters: obj({
      place_text: { type: 'string', description: 'as the user said it' },
      cleaned_query: { type: 'string', description: 'Latin-script landmark only, without "ke paas", "gate 2", "near"; e.g. "Faisal Mosque, Islamabad"' },
      note: { type: ['string', 'null'], description: 'detail that is not part of the place name, e.g. "gate 2"' },
    }),
  },
  {
    type: 'function',
    name: 'confirm_location',
    description: 'Show the location card with a mini-map and a draggable pin, then WAIT for the user. Use before submitting a ' +
      'non-emergency report (reason confirm_geocode), when GPS and the named place disagree (gps_conflict), or when no ' +
      'place is known (no_location).',
    parameters: obj({
      lat: { type: 'number' },
      lng: { type: 'number' },
      label: { type: 'string' },
      reason: { type: 'string', enum: ['confirm_geocode', 'gps_conflict', 'no_location'] },
    }),
  },
  {
    type: 'function',
    name: 'submit_report',
    description: 'Submit the report. Non-emergency reports need the user\'s "haan" to the summary first (confirmed_by_user = true).',
    parameters: obj({
      confirmed_by_user: { type: 'boolean' },
      summary_ur: { type: 'string', description: 'one line in Urdu script' },
      summary_en: { type: 'string', description: 'one line in English' },
    }),
  },
  {
    type: 'function',
    name: 'trigger_sos',
    description: 'Start an SOS for the user right now (personal danger): alerts police with the live location. Use silent = true ' +
      'when the user cannot speak safely.',
    parameters: obj({
      silent: { type: 'boolean' },
      reason: { type: 'string', description: 'short reason in English' },
    }),
  },
  {
    type: 'function',
    name: 'request_blood',
    description: 'Create a Qatra blood request (donors are matched by code). Call once the group, units and hospital are known.',
    parameters: obj({
      blood_group: { type: 'string', enum: [...BLOOD_GROUP_KEYS, 'unknown'] },
      units: { type: ['integer', 'null'] },
      hospital: { type: ['string', 'null'] },
      needed_by_text: { type: ['string', 'null'], description: 'as said, e.g. "aaj raat tak", "2 ghante mein"' },
      component: { type: ['string', 'null'], enum: ['whole_blood', 'packed_cells', 'platelets', 'plasma', null] },
      raw_text: { type: 'string', description: "the user's words" },
    }),
  },
  {
    type: 'function',
    name: 'find_medicine',
    description: 'Ask nearby pharmacies (Mil Gayi) for a medicine.',
    parameters: obj({
      medicine_name: { type: 'string' },
      strength: { type: ['string', 'null'] },
      quantity: { type: ['integer', 'null'] },
      form: { type: ['string', 'null'], enum: ['tablet', 'capsule', 'syrup', 'injection', 'inhaler', 'drops', 'cream', 'other', null] },
      alternatives_ok: { type: ['boolean', 'null'] },
    }),
  },
  {
    type: 'function',
    name: 'get_report_status',
    description: "Status of this conversation's report (report_id null) or of a given report: who was alerted, who is on the way.",
    parameters: obj({
      report_id: { type: ['string', 'null'] },
    }),
  },
]
