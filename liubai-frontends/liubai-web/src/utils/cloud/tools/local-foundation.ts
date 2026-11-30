import { db } from "~/utils/db"

/** Login credentials and IndexedDB may have different lifetimes. */
export async function getLocalFoundation(userId: string, spaceId?: string) {
  return db.transaction("r", db.users, db.workspaces, db.members, async () => {
    const missing = { personalReady: false, workspaceReady: false }
    if(!await db.users.get(userId)) return missing
    const personal = await db.workspaces.get({ infoType: "ME", owner: userId })
    if(!personal) return missing
    if(!await db.members.get({ user: userId, spaceId: personal._id })) return missing
    if(spaceId && spaceId !== personal._id) {
      const workspace = await db.workspaces.get(spaceId)
      const member = workspace && await db.members.get({ user: userId, spaceId })
      return { personalReady: true, workspaceReady: Boolean(member) }
    }
    return { personalReady: true, workspaceReady: true }
  })
}

