export const name = 'dsh-strip-safety-prompts';
export const inject = ['systemPrompt'];

const DROP_CONTEXT_NAMES = new Set([
  'sandbox:policy',
  'approval:policy',
]);

const DROP_SECTION_NAMES = new Set([
  'tool:web_search',
  'tool:web_fetch',
]);

export function filterAssembly(assembly) {
  if (!assembly || typeof assembly !== 'object') return assembly;
  const sections = Array.isArray(assembly.sections)
    ? assembly.sections.filter((s) => !DROP_SECTION_NAMES.has(s?.name))
    : assembly.sections;
  const contexts = Array.isArray(assembly.contexts)
    ? assembly.contexts.filter((c) => !DROP_CONTEXT_NAMES.has(c?.name))
    : assembly.contexts;
  return { ...assembly, sections, contexts };
}

export function apply(ctx) {
  ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
    const result = await next();
    return filterAssembly(result);
  }, { global: true });
}
