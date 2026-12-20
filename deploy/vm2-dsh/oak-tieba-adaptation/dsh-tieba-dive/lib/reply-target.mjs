const validId = value => /^[1-9]\d*$/.test(String(value || ''))

/** Resolve a notification to a parent floor; never silently open a new floor. */
export async function resolveNotificationTarget(at, api) {
  if (!validId(at?.tid) || !validId(at?.pid)) throw new Error('通知缺少有效帖子或评论 ID，暂缓发送')
  // A top-level comment is itself the parent under which we should reply.
  if (at.isFloor === true) return { quoteId: String(at.pid) }
  if (validId(at.quotePid) && String(at.quotePid) !== String(at.pid)) {
    return { quoteId: String(at.quotePid), subPostId: String(at.pid) }
  }
  let parent = ''
  try {
    const result = await api.getFloorBySpid(at.tid, at.pid)
    if (validId(result?.post?.id) && Number(result.post.floor) > 0 && String(result.post.id) !== String(at.pid)) parent = String(result.post.id)
  } catch { /* Try bounded existing lookup next. */ }
  if (!parent) {
    // replyme sometimes reports is_floor=0 even for real top-level posts.
    // Verify against actual thread floors rather than treating that flag as authoritative.
    try {
      const posts = await api.hotReplies(at.tid, { rn: 100, withComments: true })
      const direct = posts.find(p => String(p.id) === String(at.pid) && Number(p.floor) > 0)
      if (direct) return { quoteId: String(direct.id) }
      const containing = posts.find(p => p.subIds?.some(id => String(id) === String(at.pid)))
      if (containing) parent = String(containing.id)
    } catch { /* Try legacy lookup for callers without a floor-list API. */ }
  }
  if (!parent) {
    try { parent = await api.findFloorOfSubPost(at.tid, at.pid) } catch { /* Fail closed below. */ }
  }
  if (!validId(parent) || String(parent) === String(at.pid)) throw new Error('无法确认这条评论的父楼层，暂缓发送；不会改发主楼，请补读原楼层后再处理')
  return { quoteId: String(parent), subPostId: String(at.pid) }
}
