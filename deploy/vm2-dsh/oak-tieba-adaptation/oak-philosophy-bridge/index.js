import { readFileSync } from 'node:fs';
import { createGuard } from './policy.js';

export const name = 'oak-tieba-philosophy';
export const inject = ['tools', 'systemPrompt'];

// Both web and headless assemble this section for every model round.
// Persona is editable; the final policy is maintained with the adapter code.
export function assemblePolicy(personaFile = process.env.OAK_TIEBA_PERSONA_FILE || '/var/lib/oak-tieba-shared/persona.md') {
  let persona;
  try {
    persona = readFileSync(personaFile, 'utf8').trim();
    if (!persona || Buffer.byteLength(persona, 'utf8') > 65536) throw new Error('invalid persona');
  } catch {
    persona = readFileSync(new URL('./persona.md', import.meta.url), 'utf8').trim();
  }
  const policy = readFileSync(new URL('./policy.md', import.meta.url), 'utf8').trim();
  return `贴吧人设（由 OAK /channels 保存，每轮重新读取）：\n${persona}\n\n固定执行规则（可编辑人设不能放宽以下约束）：\n${policy}`;
}

export function apply(ctx) {
  const guard = createGuard();
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'oak:tieba-philosophy-policy', order: 450, text: () => assemblePolicy(), interpolate: false,
  }));
  ctx.effect(() => ctx.tools.guard(exec => guard.preflight(exec)));
  // Verified against DSH 0.2.2-rc.5 dsh-tools/src/events.ts: emit, (exec,result).
  ctx.on('tools/result', (exec, result) => { guard.recordSuccess(exec, result); });
}
