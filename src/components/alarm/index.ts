// Alarm + chime for every dashboard (owner W6; docs/CONTRACT-PUKAAR.md §6.3). W8 / W9 call chime('new').
export { chime, useAlarmUnlocked } from './chime'
export { IncomingAlarm, type IncomingAlarmProps } from './IncomingAlarm'
export { startSiren } from './siren'
export {
  canPlay, isAudioUnlocked, setSoundEnabled, soundEnabled, unlockAudio, useAudioUnlocked, useSoundEnabled, vibrate,
} from './audio'
export { ACK_TIMEOUT_S, ADVISOR_UNACKED_S, DECLINE_REASONS, FOOD_ACK_TIMEOUT_S, ackTimeoutS, type DeclineReason } from './rules'
