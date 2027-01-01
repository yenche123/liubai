// 用户远端登录成功后
// 把远端信息 LiuSpaceAndMember 分别存入 users workspaces members 中

import type { LiuSpaceAndMember } from "~/types/types-cloud";
import type { 
  UserLocalTable, 
  WorkspaceLocalTable, 
  MemberLocalTable,
} from "~/types/types-table";
import Dexie from "dexie";
import { db } from "~/utils/db";
import time from "~/utils/basic/time"
import { CloudFiler } from "~/utils/cloud/CloudFiler";
import type { Res_UserLoginNormal } from "~/requests/req-types";

async function handleUser(
  userId: string,
  d: Res_UserLoginNormal,
  onlyMissing: boolean,
) {

  // 1. get user
  const res1 = await db.users.get(userId)

  // 2. create user if not exist
  if(!res1 || !res1._id) {
    await createUser(userId, d)
    return
  }

  if(onlyMissing) return

  // 3. update user
  const u: Partial<UserLocalTable> = {
    subscription: d.subscription,
    updatedStamp: time.getTime(),
    email: d.email,
    github_id: d.github_id,
    open_id: d.open_id,
  }
  await db.users.update(userId, u)
}

async function handleSpaceAndMembers(
  userId: string,
  spaceMemberList: LiuSpaceAndMember[],
  downloads: AvatarDownload[],
) {
  for(let i=0; i<spaceMemberList.length; i++) {
    const v = spaceMemberList[i]

    // 1. 查找 workspace
    const res1 = await db.workspaces.get(v.spaceId)

    // 1.2 若查无 workspace 就去创建；若存在，无需修改，修改流程交给 enter
    if(!res1 || !res1._id) {
      await createSpace(v, downloads)
    }

    // 2. 查找 member
    const res2 = await db.members.get(v.memberId)
    if(!res2 || !res2._id) {
      await createMember(userId, v, downloads)
    }
  }
}

async function createSpace(
  v: LiuSpaceAndMember,
  downloads: AvatarDownload[],
) {
  const { image: avatar, useCloud } = CloudFiler.imageFromCloudToStore(v.space_avatar)
  const t = time.getTime()
  const data: WorkspaceLocalTable = {
    _id: v.spaceId,
    infoType: v.spaceType,
    oState: v.space_oState,
    owner: v.space_owner,
    insertedStamp: t,
    updatedStamp: t,
    name: v.space_name,
    avatar,
    tagList: v.space_tagList,
    stateConfig: v.space_stateConfig,
    config: v.space_config,
  }
  await db.workspaces.add(data)

  if(useCloud) {
    downloads.push({ table: "workspaces", id: data._id })
  }

}

async function createMember(
  userId: string,
  v: LiuSpaceAndMember,
  downloads: AvatarDownload[],
) {
  const { image: avatar, useCloud } = CloudFiler.imageFromCloudToStore(v.member_avatar)
  const b1 = time.getBasicStampWhileAdding()

  
  const data: MemberLocalTable = {
    ...b1,
    _id: v.memberId,
    spaceId: v.spaceId,
    user: userId,
    oState: v.member_oState,
    name: v.member_name,
    avatar,
    config: v.member_config,
    notification: v.member_notification,
  }
  await db.members.add(data)

  // notify CloudFiler to download images
  if(useCloud) {
    downloads.push({ table: "members", id: data._id })
  }
}


async function createUser(
  userId: string,
  d: Res_UserLoginNormal,
) {
  const t = time.getTime()
  const data: UserLocalTable = {
    _id: userId,
    insertedStamp: t,
    updatedStamp: t,
    lastRefresh: t,
    subscription: d.subscription,
    email: d.email,
    github_id: d.github_id,
    open_id: d.open_id,
  }

  await db.users.add(data)

}

interface AvatarDownload {
  table: "workspaces" | "members"
  id: string
}

/** Shared by login and cache recovery. Existing local edits remain authoritative. */
export async function hydrateCloudUser(
  userId: string,
  d: Res_UserLoginNormal,
  opt: { onlyMissing?: boolean; signal?: AbortSignal } = {},
) {
  const downloads: AvatarDownload[] = []
  let abort: (() => void) | undefined
  try {
    await db.transaction("rw", db.users, db.workspaces, db.members, async () => {
      const transaction = Dexie.currentTransaction
      if(!transaction) throw new Error("Missing cache recovery transaction")
      abort = () => {
        try {
          transaction.abort()
        } catch(err) {
          // IndexedDB may have started committing before Dexie receives oncomplete.
          if(!(err instanceof DOMException && err.name === "InvalidStateError")) throw err
        }
      }
      if(opt.signal?.aborted) throw new Error("Cache recovery cancelled")
      opt.signal?.addEventListener("abort", abort, { once: true })
      await handleUser(userId, d, opt.onlyMissing ?? false)
      await handleSpaceAndMembers(userId, d.spaceMemberList ?? [], downloads)
    })
  } catch(err) {
    console.warn("Failed to initialize local account data", err)
    return false
  } finally {
    if(abort) opt.signal?.removeEventListener("abort", abort)
  }

  // Schedule avatar downloads only after all records have committed.
  for(const { table, id } of downloads) CloudFiler.notify(table, id)
  return true
}
