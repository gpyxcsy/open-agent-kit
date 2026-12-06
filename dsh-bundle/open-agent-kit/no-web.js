export const name = 'oak-no-web'
export const inject = ['tools']

const blocked = new Set(['web_search', 'web_fetch', 'exa_search', 'exa_fetch'])

export function apply(ctx) {
  // Global guards cover both native calls and PTC dispatch, including later registrations.
  ctx.tools.guard(({ name }) => blocked.has(name) ? 'Web search and fetch are disabled by Open Agent Kit policy.' : undefined)
}
