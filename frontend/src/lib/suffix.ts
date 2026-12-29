/**
 * Приписка к имени обработанного файла: «_anvil» и название пресета —
 * «ролик_anvil_баланс.mp4». В папке потом сразу видно, чем сжимали, а
 * не только вес. Формат в приписку не идёт: его и так видно по расширению.
 * Пресет погас (настроили вручную) — только «_anvil».
 *
 * Своё слово из настроек встаёт на место «anvil», а название пресета
 * остаётся: «ролик_моё_баланс.mp4».
 */
const PRESET_WORDS: Record<string, string> = {
  pack_quality: 'качество',
  pack_balanced: 'баланс',
  pack_economy: 'экономия',
  pack_h264: 'h264',
  remux_mp4: 'конвертация',
  stream_copy: 'без_сжатия',
  opus_96: 'баланс',
  mp3_192_compat: 'баланс',
}

export function outputSuffix(presetId?: string | null, own = '', cutting = false): string {
  // Подчёркивания по краям человек мог поставить сам — двойных не нужно.
  const tag = own.replace(/^_+|_+$/g, '') || 'anvil'
  // Для «Без сжатия» приписку «без_сжатия» ставим только при обрезке; при
  // смене контейнера или вшивке/вырезке дорожек достаточно базового тега.
  if (presetId === 'stream_copy' && !cutting) return `_${tag}`
  const word = presetId ? PRESET_WORDS[presetId] : undefined
  return word ? `_${tag}_${word}` : `_${tag}`
}
